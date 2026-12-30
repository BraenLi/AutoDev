import type {
  DecisionRecord,
  DecisionResolution,
  OutboundMessage,
} from "../../contracts/src/index.ts";
import type { TaskStore } from "../../harness/src/index.ts";

interface PendingEntry {
  record: DecisionRecord;
  outbound: OutboundMessage;
  resolve: (resolution: DecisionResolution) => void;
  reject: (err: Error) => void;
}

export class DecisionBus {
  private pending = new Map<string, PendingEntry>();
  private store: TaskStore;

  constructor(store: TaskStore) {
    this.store = store;
  }

  listPending(): Array<{ record: DecisionRecord; outbound: OutboundMessage }> {
    return Array.from(this.pending.values()).map(({ record, outbound }) => ({
      record,
      outbound,
    }));
  }

  registerAndWait(
    record: DecisionRecord,
    outbound: OutboundMessage,
  ): Promise<DecisionResolution> {
    return new Promise<DecisionResolution>((resolve, reject) => {
      this.pending.set(record.id, { record, outbound, resolve, reject });
    });
  }

  resolveDecision(resolution: DecisionResolution): {
    ok: boolean;
    record?: DecisionRecord;
    error?: string;
  } {
    const entry = this.pending.get(resolution.decisionId);
    if (!entry) {
      return { ok: false, error: `No pending decision with id ${resolution.decisionId}` };
    }

    const updated = this.store.resolveDecision(
      entry.record.taskId,
      resolution.decisionId,
      resolution.selectedOption,
      resolution.resolvedBy,
      resolution.channel,
      resolution.comment,
    );

    this.pending.delete(resolution.decisionId);
    entry.resolve(resolution);
    return { ok: true, record: updated };
  }

  cancelAll(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      entry.reject(new Error(`Decision ${id} cancelled: ${reason}`));
      this.pending.delete(id);
    }
  }
}
