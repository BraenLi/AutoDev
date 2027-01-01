import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ALLOWED_TRANSITIONS,
  type AgentRole,
  type ChannelSource,
  type DecisionRecord,
  type LedgerEvent,
  type TaskManifest,
  type TaskState,
  type WorkerQuestionCategory,
  type WorkerQuestionRecord,
  type WorkerRole,
} from "../../contracts/src/index.ts";

export interface CreateTaskInput {
  title: string;
  description: string;
  baseBranch?: string;
  maxReworkRounds?: number;
  source?: ChannelSource;
  taskId?: string;
}

export interface CreateWorkerQuestionInput {
  taskId: string;
  runId: string;
  role: WorkerRole;
  question: string;
  category: WorkerQuestionCategory;
  blocking: boolean;
  options?: string[];
  recommended?: string;
  contextRefs?: string[];
  resumeSessionDir?: string;
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function withFileLock<T>(targetPath: string, fn: () => T, timeoutMs = 5_000): T {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 10_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock for ${targetPath}`);
      }
      sleepSync(10);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

export class TaskStore {
  private tasksRoot: string;

  constructor(repoRoot: string, runtimeDir = "runtime") {
    this.tasksRoot = path.resolve(repoRoot, runtimeDir, "tasks");
    fs.mkdirSync(this.tasksRoot, { recursive: true });
  }

  getTaskDir(taskId: string): string {
    return path.join(this.tasksRoot, taskId);
  }

  getArtifactDir(taskId: string, role: "pm" | "dev" | "qa"): string {
    return path.join(this.getTaskDir(taskId), "artifacts", role);
  }

  getSessionDir(taskId: string, role: AgentRole): string {
    return path.join(this.getTaskDir(taskId), "sessions", role);
  }

  getLogsDir(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "logs");
  }

  getWorkOrdersDir(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "work-orders");
  }

  getQuestionsDir(taskId: string): string {
    const dir = path.join(this.getTaskDir(taskId), "questions");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getManifestPath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "manifest.json");
  }

  private getLedgerPath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "ledger.jsonl");
  }

  private getDecisionsDir(taskId: string): string {
    const dir = path.join(this.getTaskDir(taskId), "decisions");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private generateTaskId(): string {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, "0");
    const d = String(now.getUTCDate()).padStart(2, "0");
    const rand = crypto.randomBytes(2).toString("hex");
    return `TASK-${y}${m}${d}-${rand}`;
  }

  createTask(input: CreateTaskInput): TaskManifest {
    const taskId = input.taskId ?? this.generateTaskId();
    if (fs.existsSync(this.getManifestPath(taskId))) {
      throw new Error(`Task ${taskId} already exists`);
    }

    const dirs = [
      this.getArtifactDir(taskId, "pm"),
      this.getArtifactDir(taskId, "dev"),
      this.getArtifactDir(taskId, "qa"),
      this.getSessionDir(taskId, "leader"),
      this.getSessionDir(taskId, "pm"),
      this.getSessionDir(taskId, "dev"),
      this.getSessionDir(taskId, "qa"),
      this.getLogsDir(taskId),
      this.getWorkOrdersDir(taskId),
      this.getDecisionsDir(taskId),
      this.getQuestionsDir(taskId),
    ];
    for (const dir of dirs) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const now = new Date().toISOString();
    const manifest: TaskManifest = {
      taskId,
      title: input.title,
      description: input.description,
      state: "INTAKE",
      baseBranch: input.baseBranch ?? "main",
      devBranch: `autodev/${taskId}`,
      reworkRound: 0,
      maxReworkRounds: input.maxReworkRounds ?? 3,
      source: input.source ?? { channel: "cli" },
      createdAt: now,
      updatedAt: now,
      artifacts: {
        pmDir: this.getArtifactDir(taskId, "pm"),
        devDir: this.getArtifactDir(taskId, "dev"),
        qaDir: this.getArtifactDir(taskId, "qa"),
      },
    };

    this.writeManifest(manifest);
    this.appendLedger(taskId, "leader", "task_created", {
      title: manifest.title,
      source: manifest.source,
    });
    return manifest;
  }

  getTask(taskId: string): TaskManifest {
    const manifestPath = this.getManifestPath(taskId);
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as TaskManifest;
  }

  listTasks(): TaskManifest[] {
    if (!fs.existsSync(this.tasksRoot)) return [];
    const entries = fs.readdirSync(this.tasksRoot, { withFileTypes: true });
    const tasks: TaskManifest[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = this.getManifestPath(entry.name);
      if (fs.existsSync(manifestPath)) {
        tasks.push(JSON.parse(fs.readFileSync(manifestPath, "utf8")) as TaskManifest);
      }
    }
    return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  updateTask(taskId: string, updater: (manifest: TaskManifest) => void): TaskManifest {
    const manifestPath = this.getManifestPath(taskId);
    return withFileLock(manifestPath, () => {
      const manifest = this.getTask(taskId);
      updater(manifest);
      manifest.updatedAt = new Date().toISOString();
      this.writeManifest(manifest);
      return manifest;
    });
  }

  transitionTask(
    taskId: string,
    toState: TaskState,
    reason: string,
    actor: AgentRole | "human" | "harness" | "hub" = "leader",
  ): TaskManifest {
    const manifestPath = this.getManifestPath(taskId);
    let fromState!: TaskState;
    const manifest = withFileLock(manifestPath, () => {
      const current = this.getTask(taskId);
      fromState = current.state;
      const allowed = ALLOWED_TRANSITIONS[fromState];

      if (!allowed.includes(toState)) {
        throw new Error(
          `Invalid state transition for ${taskId}: ${fromState} -> ${toState} (allowed: ${allowed.join(", ") || "none"})`,
        );
      }

      current.previousState = fromState;
      current.state = toState;
      if (toState === "REWORK") {
        current.reworkRound += 1;
      }
      current.updatedAt = new Date().toISOString();
      this.writeManifest(current);
      return current;
    });

    this.appendLedger(taskId, actor, "state_transition", {
      fromState,
      toState,
      reason,
      reworkRound: manifest.reworkRound,
    });

    return manifest;
  }

  appendLedger(
    taskId: string,
    actor: LedgerEvent["actor"],
    type: LedgerEvent["type"],
    payload: Record<string, unknown>,
  ): LedgerEvent {
    const ledgerPath = this.getLedgerPath(taskId);
    return withFileLock(ledgerPath, () => {
      let seq = 1;
      if (fs.existsSync(ledgerPath)) {
        const content = fs.readFileSync(ledgerPath, "utf8").trim();
        if (content) {
          seq = content.split("\n").length + 1;
        }
      }

      const event: LedgerEvent = {
        seq,
        timestamp: new Date().toISOString(),
        taskId,
        actor,
        type,
        payload,
      };

      fs.appendFileSync(ledgerPath, JSON.stringify(event) + "\n", "utf8");
      return event;
    });
  }

  readLedger(taskId: string): LedgerEvent[] {
    const ledgerPath = this.getLedgerPath(taskId);
    if (!fs.existsSync(ledgerPath)) return [];
    const lines = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean);
    return lines.map((line) => JSON.parse(line) as LedgerEvent);
  }

  createDecision(
    taskId: string,
    question: string,
    options: string[],
    contextRefs: string[] = [],
    parentQuestionId?: string,
  ): DecisionRecord {
    const id = `DEC-${crypto.randomBytes(3).toString("hex")}`;
    const record: DecisionRecord = {
      id,
      taskId,
      question,
      options,
      contextRefs,
      ...(parentQuestionId ? { parentQuestionId } : {}),
      status: "pending",
      requestedAt: new Date().toISOString(),
    };
    const filePath = path.join(this.getDecisionsDir(taskId), `${id}.json`);
    writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n");

    this.updateTask(taskId, (m) => {
      m.pendingDecisionId = id;
    });
    this.appendLedger(taskId, "leader", "decision_requested", {
      decisionId: id,
      question,
      options,
      parentQuestionId,
    });
    return record;
  }

  getDecision(taskId: string, decisionId: string): DecisionRecord {
    const filePath = path.join(this.getDecisionsDir(taskId), `${decisionId}.json`);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Decision not found: ${decisionId} (task ${taskId})`);
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as DecisionRecord;
  }

  listDecisions(taskId: string): DecisionRecord[] {
    const dir = path.join(this.getTaskDir(taskId), "decisions");
    if (!fs.existsSync(dir)) return [];
    const results: DecisionRecord[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        results.push(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as DecisionRecord);
      } catch {
        // ignore
      }
    }
    return results.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  }

  listAllPendingDecisions(): DecisionRecord[] {
    const results: DecisionRecord[] = [];
    for (const task of this.listTasks()) {
      const dir = path.join(this.getTaskDir(task.taskId), "decisions");
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as DecisionRecord;
          if (rec.status === "pending") results.push(rec);
        } catch {
          // ignore
        }
      }
    }
    return results.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  }

  resolveDecision(
    taskId: string,
    decisionId: string,
    selectedOption: string,
    resolvedBy: string,
    channel: "cli" | "feishu",
    comment?: string,
  ): DecisionRecord {
    const filePath = path.join(this.getDecisionsDir(taskId), `${decisionId}.json`);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Decision not found: ${decisionId} (task ${taskId})`);
    }
    const record = withFileLock(filePath, () => {
      const current = JSON.parse(fs.readFileSync(filePath, "utf8")) as DecisionRecord;
      current.status = "resolved";
      current.selectedOption = selectedOption;
      current.resolvedBy = resolvedBy;
      current.resolvedChannel = channel;
      current.comment = comment;
      current.resolvedAt = new Date().toISOString();
      writeFileAtomic(filePath, JSON.stringify(current, null, 2) + "\n");
      return current;
    });

    this.updateTask(taskId, (m) => {
      if (m.pendingDecisionId === decisionId) {
        m.pendingDecisionId = undefined;
      }
    });
    this.appendLedger(taskId, "human", "decision_resolved", {
      decisionId,
      selectedOption,
      resolvedBy,
      channel,
      comment,
    });
    return record;
  }

  createWorkerQuestion(input: CreateWorkerQuestionInput): WorkerQuestionRecord {
    const id = `Q-${crypto.randomBytes(3).toString("hex")}`;
    const record: WorkerQuestionRecord = {
      id,
      taskId: input.taskId,
      runId: input.runId,
      role: input.role,
      question: input.question,
      category: input.category,
      blocking: input.blocking,
      options: input.options ?? [],
      recommended: input.recommended,
      contextRefs: input.contextRefs ?? [],
      resumeSessionDir: input.resumeSessionDir,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    const filePath = path.join(this.getQuestionsDir(input.taskId), `${id}.json`);
    writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n");
    this.appendLedger(input.taskId, input.role, "worker_question_asked", {
      questionId: id,
      runId: input.runId,
      category: input.category,
      blocking: input.blocking,
      question: input.question,
    });
    return record;
  }

  getWorkerQuestion(taskId: string, questionId: string): WorkerQuestionRecord {
    const filePath = path.join(this.getQuestionsDir(taskId), `${questionId}.json`);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Worker question not found: ${questionId} (task ${taskId})`);
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as WorkerQuestionRecord;
  }

  findWorkerQuestionById(questionId: string): WorkerQuestionRecord | null {
    for (const task of this.listTasks()) {
      const filePath = path.join(this.getTaskDir(task.taskId), "questions", `${questionId}.json`);
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, "utf8")) as WorkerQuestionRecord;
      }
    }
    return null;
  }

  listWorkerQuestions(
    taskId?: string,
    status?: WorkerQuestionRecord["status"],
  ): WorkerQuestionRecord[] {
    const taskIds = taskId ? [taskId] : this.listTasks().map((t) => t.taskId);
    const results: WorkerQuestionRecord[] = [];
    for (const tid of taskIds) {
      const dir = path.join(this.getTaskDir(tid), "questions");
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const rec = JSON.parse(
            fs.readFileSync(path.join(dir, file), "utf8"),
          ) as WorkerQuestionRecord;
          if (!status || rec.status === status) results.push(rec);
        } catch {
          // ignore
        }
      }
    }
    return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  updateWorkerQuestion(
    taskId: string,
    questionId: string,
    updater: (record: WorkerQuestionRecord) => void,
  ): WorkerQuestionRecord {
    const filePath = path.join(this.getQuestionsDir(taskId), `${questionId}.json`);
    return withFileLock(filePath, () => {
      const record = this.getWorkerQuestion(taskId, questionId);
      updater(record);
      writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n");
      return record;
    });
  }

  getTaskSnapshot(taskId: string): Record<string, unknown> {
    const manifest = this.getTask(taskId);
    const listFiles = (dir: string) =>
      fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => !f.startsWith(".")).sort()
        : [];

    const ledger = this.readLedger(taskId);
    const pendingQuestions = this.listWorkerQuestions(taskId, "pending");
    const escalatedQuestions = this.listWorkerQuestions(taskId, "escalated");

    return {
      manifest,
      reworkBudgetRemaining: Math.max(0, manifest.maxReworkRounds - manifest.reworkRound),
      artifactFiles: {
        pm: listFiles(manifest.artifacts.pmDir),
        dev: listFiles(manifest.artifacts.devDir),
        qa: listFiles(manifest.artifacts.qaDir),
      },
      pendingQuestions,
      escalatedQuestions,
      recentEvents: ledger.slice(-10),
    };
  }

  private writeManifest(manifest: TaskManifest): void {
    const manifestPath = this.getManifestPath(manifest.taskId);
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }
}
