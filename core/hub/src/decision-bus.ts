import type {
  ChannelType,
  DecisionRecord,
  DecisionResolution,
  OutboundMessage,
} from "../../contracts/src/index.ts";
import type { TaskStore } from "../../harness/src/index.ts";

interface PendingEntry {
  record: DecisionRecord;
  outbound?: OutboundMessage;
  threadKey?: string;
  resolve?: (resolution: DecisionResolution) => void;
  reject?: (err: Error) => void;
}

export function makeThreadKey(
  channel: ChannelType,
  chatId?: string,
  threadId?: string,
): string | undefined {
  if (!chatId && !threadId) return undefined;
  return `${channel}:${chatId ?? ""}:${threadId ?? ""}`;
}

export class DecisionBus {
  private pending = new Map<string, PendingEntry>();
  private threadIndex = new Map<string, string[]>();
  private store: TaskStore;

  constructor(store: TaskStore) {
    this.store = store;
  }

  hydratePendingFromStore(): DecisionRecord[] {
    const hydrated: DecisionRecord[] = [];
    for (const record of this.store.listAllPendingDecisions()) {
      if (this.pending.has(record.id)) continue;
      let threadKey: string | undefined;
      try {
        const task = this.store.getTask(record.taskId);
        threadKey = makeThreadKey(task.source.channel, task.source.chatId, task.source.threadId);
      } catch {
        // ignore
      }
      this.registerPending(record, undefined, threadKey);
      hydrated.push(record);
    }
    return hydrated;
  }

  listPending(): Array<{ record: DecisionRecord; outbound?: OutboundMessage }> {
    return Array.from(this.pending.values()).map(({ record, outbound }) => ({
      record,
      outbound,
    }));
  }

  private addToThreadIndex(threadKey: string, decisionId: string): void {
    const queue = this.threadIndex.get(threadKey) ?? [];
    if (!queue.includes(decisionId)) {
      queue.push(decisionId);
      this.threadIndex.set(threadKey, queue);
    }
  }

  private removeFromThreadIndex(threadKey: string, decisionId: string): void {
    const queue = this.threadIndex.get(threadKey);
    if (!queue) return;
    const next = queue.filter((id) => id !== decisionId);
    if (next.length === 0) {
      this.threadIndex.delete(threadKey);
    } else {
      this.threadIndex.set(threadKey, next);
    }
  }

  registerPending(
    record: DecisionRecord,
    outbound?: OutboundMessage,
    threadKey?: string,
  ): void {
    const resolvedKey =
      threadKey ??
      (outbound
        ? makeThreadKey(outbound.targetChannel ?? "cli", outbound.chatId, outbound.threadId)
        : undefined);
    this.pending.set(record.id, { record, outbound, threadKey: resolvedKey });
    if (resolvedKey) {
      this.addToThreadIndex(resolvedKey, record.id);
    }
  }

  registerAndWait(
    record: DecisionRecord,
    outbound: OutboundMessage,
    threadKey?: string,
  ): Promise<DecisionResolution> {
    const resolvedKey =
      threadKey ??
      makeThreadKey(outbound.targetChannel ?? "cli", outbound.chatId, outbound.threadId);
    return new Promise<DecisionResolution>((resolve, reject) => {
      this.pending.set(record.id, { record, outbound, threadKey: resolvedKey, resolve, reject });
      if (resolvedKey) {
        this.addToThreadIndex(resolvedKey, record.id);
      }
    });
  }

  findPendingDecisionByThread(
    channel: ChannelType,
    chatId?: string,
    threadId?: string,
  ): DecisionRecord | null {
    const exactKey = makeThreadKey(channel, chatId, threadId);
    if (exactKey) {
      const queue = this.threadIndex.get(exactKey);
      if (queue) {
        for (const id of queue) {
          const entry = this.pending.get(id);
          if (entry) return entry.record;
        }
      }
    }
    return null;
  }

  resolveDecision(resolution: DecisionResolution): {
    ok: boolean;
    record?: DecisionRecord;
    normalizedOption?: string;
    error?: string;
  } {
    const entry = this.pending.get(resolution.decisionId);
    if (!entry) {
      return { ok: false, error: `No pending decision with id ${resolution.decisionId}` };
    }

    // Allow 1-based numeric index shortcut (e.g. "/decide DEC-xxx 1")
    let finalOption = resolution.selectedOption;
    if (/^\d+$/.test(finalOption.trim())) {
      const idx = Number(finalOption.trim()) - 1;
      if (idx >= 0 && idx < entry.record.options.length) {
        finalOption = entry.record.options[idx];
      }
    }

    const updated = this.store.resolveDecision(
      entry.record.taskId,
      resolution.decisionId,
      finalOption,
      resolution.resolvedBy,
      resolution.channel,
      resolution.comment,
    );

    if (entry.threadKey) {
      this.removeFromThreadIndex(entry.threadKey, resolution.decisionId);
    }
    this.pending.delete(resolution.decisionId);

    const normalizedResolution: DecisionResolution = {
      ...resolution,
      selectedOption: finalOption,
    };
    if (entry.resolve) {
      entry.resolve(normalizedResolution);
    }
    return { ok: true, record: updated, normalizedOption: finalOption };
  }

  cancelAll(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.reject) {
        entry.reject(new Error(`Decision ${id} cancelled: ${reason}`));
      }
      this.pending.delete(id);
    }
    this.threadIndex.clear();
  }
}
