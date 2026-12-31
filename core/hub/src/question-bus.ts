import type { WorkerQuestionRecord } from "../../contracts/src/index.ts";
import type { TaskStore } from "../../harness/src/index.ts";

export interface FastPathResolution {
  status: "answered" | "suspended_for_human";
  questionId: string;
  answer?: string;
  answeredBy?: "leader" | "human";
  decisionId?: string;
  reason?: string;
}

interface PendingWaiter {
  record: WorkerQuestionRecord;
  resolve: (res: FastPathResolution) => void;
  timer: NodeJS.Timeout;
}

export class QuestionBus {
  private waiters = new Map<string, PendingWaiter>();
  private store: TaskStore;

  constructor(store: TaskStore) {
    this.store = store;
  }

  hasActiveWaiter(questionId: string): boolean {
    return this.waiters.has(questionId);
  }

  registerAndWaitFastPath(
    record: WorkerQuestionRecord,
    fastPathTimeoutMs: number,
  ): Promise<FastPathResolution> {
    if (!record.blocking || fastPathTimeoutMs <= 0) {
      return Promise.resolve({
        status: "suspended_for_human",
        questionId: record.id,
        reason: "Fast-path disabled",
      });
    }

    return new Promise<FastPathResolution>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(record.id);
        resolve({
          status: "suspended_for_human",
          questionId: record.id,
          reason: `Fast-path window (${fastPathTimeoutMs}ms) elapsed; suspending cleanly for durable reply.`,
        });
      }, fastPathTimeoutMs);

      this.waiters.set(record.id, { record, resolve, timer });
    });
  }

  answerQuestion(
    questionId: string,
    answer: string,
    answeredBy: "leader" | "human" = "leader",
  ): { ok: boolean; record?: WorkerQuestionRecord; deliveredViaFastPath: boolean; error?: string } {
    const found = this.store.findWorkerQuestionById(questionId);
    if (!found) {
      return { ok: false, deliveredViaFastPath: false, error: `Question not found: ${questionId}` };
    }

    const updated = this.store.updateWorkerQuestion(found.taskId, found.id, (q) => {
      q.status = answeredBy === "human" ? "resolved" : "answered";
      q.answer = answer;
      q.answeredBy = answeredBy;
      q.answeredAt = new Date().toISOString();
    });

    this.store.appendLedger(found.taskId, answeredBy, "worker_question_answered", {
      questionId: found.id,
      runId: found.runId,
      role: found.role,
      answer,
      answeredBy,
    });

    const waiter = this.waiters.get(found.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(found.id);
      waiter.resolve({
        status: "answered",
        questionId: found.id,
        answer,
        answeredBy,
      });
      return { ok: true, record: updated, deliveredViaFastPath: true };
    }

    return { ok: true, record: updated, deliveredViaFastPath: false };
  }

  escalateQuestion(
    questionId: string,
    decisionId: string,
  ): { ok: boolean; record?: WorkerQuestionRecord; suspendedLiveWorker: boolean; error?: string } {
    const found = this.store.findWorkerQuestionById(questionId);
    if (!found) {
      return { ok: false, suspendedLiveWorker: false, error: `Question not found: ${questionId}` };
    }

    const updated = this.store.updateWorkerQuestion(found.taskId, found.id, (q) => {
      q.status = "escalated";
      q.escalatedDecisionId = decisionId;
    });

    this.store.appendLedger(found.taskId, "leader", "worker_question_escalated", {
      questionId: found.id,
      runId: found.runId,
      role: found.role,
      decisionId,
    });

    const waiter = this.waiters.get(found.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(found.id);
      waiter.resolve({
        status: "suspended_for_human",
        questionId: found.id,
        decisionId,
        reason: `Leader escalated ${found.id} to human decision ${decisionId}`,
      });
      return { ok: true, record: updated, suspendedLiveWorker: true };
    }

    return { ok: true, record: updated, suspendedLiveWorker: false };
  }

  cancelAll(reason: string): void {
    for (const [id, waiter] of this.waiters.entries()) {
      clearTimeout(waiter.timer);
      waiter.resolve({
        status: "suspended_for_human",
        questionId: id,
        reason,
      });
      this.waiters.delete(id);
    }
  }
}
