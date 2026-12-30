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
} from "../../contracts/src/index.ts";

export interface CreateTaskInput {
  title: string;
  description: string;
  baseBranch?: string;
  maxReworkRounds?: number;
  source?: ChannelSource;
  taskId?: string;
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

  private getManifestPath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "manifest.json");
  }

  private getLedgerPath(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "ledger.jsonl");
  }

  private getDecisionsDir(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "decisions");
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
    const taskDir = this.getTaskDir(taskId);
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
    const manifest = this.getTask(taskId);
    updater(manifest);
    manifest.updatedAt = new Date().toISOString();
    this.writeManifest(manifest);
    return manifest;
  }

  transitionTask(
    taskId: string,
    toState: TaskState,
    reason: string,
    actor: AgentRole | "human" | "harness" | "hub" = "leader",
  ): TaskManifest {
    const manifest = this.getTask(taskId);
    const fromState = manifest.state;
    const allowed = ALLOWED_TRANSITIONS[fromState];

    if (!allowed.includes(toState)) {
      throw new Error(
        `Invalid state transition for ${taskId}: ${fromState} -> ${toState} (allowed: ${allowed.join(", ") || "none"})`,
      );
    }

    manifest.previousState = fromState;
    manifest.state = toState;
    if (toState === "REWORK") {
      manifest.reworkRound += 1;
    }
    manifest.updatedAt = new Date().toISOString();
    this.writeManifest(manifest);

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
  ): DecisionRecord {
    const id = `DEC-${crypto.randomBytes(3).toString("hex")}`;
    const record: DecisionRecord = {
      id,
      taskId,
      question,
      options,
      contextRefs,
      status: "pending",
      requestedAt: new Date().toISOString(),
    };
    const filePath = path.join(this.getDecisionsDir(taskId), `${id}.json`);
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + "\n", "utf8");

    this.updateTask(taskId, (m) => {
      m.pendingDecisionId = id;
    });
    this.appendLedger(taskId, "leader", "decision_requested", {
      decisionId: id,
      question,
      options,
    });
    return record;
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
    const record = JSON.parse(fs.readFileSync(filePath, "utf8")) as DecisionRecord;
    record.status = "resolved";
    record.selectedOption = selectedOption;
    record.resolvedBy = resolvedBy;
    record.resolvedChannel = channel;
    record.comment = comment;
    record.resolvedAt = new Date().toISOString();
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + "\n", "utf8");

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

  getTaskSnapshot(taskId: string): Record<string, unknown> {
    const manifest = this.getTask(taskId);
    const listFiles = (dir: string) =>
      fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => !f.startsWith(".")).sort()
        : [];

    const ledger = this.readLedger(taskId);
    return {
      manifest,
      reworkBudgetRemaining: Math.max(0, manifest.maxReworkRounds - manifest.reworkRound),
      artifactFiles: {
        pm: listFiles(manifest.artifacts.pmDir),
        dev: listFiles(manifest.artifacts.devDir),
        qa: listFiles(manifest.artifacts.qaDir),
      },
      recentEvents: ledger.slice(-10),
    };
  }

  private writeManifest(manifest: TaskManifest): void {
    const manifestPath = this.getManifestPath(manifest.taskId);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }
}
