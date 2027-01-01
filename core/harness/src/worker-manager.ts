import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AutoDevConfig,
  type BudgetConfig,
  type DispatchAsyncAck,
  type DispatchWorkerRequest,
  type SessionMode,
  type WorkerProgressSnapshot,
  type WorkerRole,
  type WorkerRunResult,
  type WorkOrder,
} from "../../contracts/src/index.ts";
import { evaluateContractGate, type ContractGateResult } from "./contract-gate.ts";
import type { PathGuardPolicy } from "./extensions/path-guard.ts";
import { PiRpcClient, type PiRpcEvent } from "./pi-rpc-client.ts";
import type { TaskStore } from "./state-machine.ts";
import type { WorktreeManager } from "./worktree-manager.ts";

interface ActiveRun {
  runId: string;
  taskId: string;
  role: WorkerRole;
  client: PiRpcClient;
  abortedByLeader: boolean;
  startedAtMs: number;
  startedAtIso: string;
  turns: number;
  toolCalls: number;
  lastEventType: string;
  lastToolName?: string;
  lastTextPreview: string;
  sessionDir: string;
  logPath: string;
  completionPromise: Promise<WorkerRunResult>;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PATH_GUARD_EXT_PATH = path.resolve(THIS_DIR, "extensions", "path-guard.ts");
export const WORKER_COMM_EXT_PATH = path.resolve(THIS_DIR, "extensions", "worker-comm.ts");

export function resolveCellDir(repoRoot: string, config: AutoDevConfig, role: WorkerRole): string {
  return path.resolve(repoRoot, config.cellDirs[role]);
}

export function buildCellEvolutionAllowlist(
  repoRoot: string,
  config: AutoDevConfig,
  role: WorkerRole,
): string[] {
  const cellDir = resolveCellDir(repoRoot, config, role);
  return config.cellEvolutionSubdirs[role].map((sub) => {
    const abs = path.join(cellDir, sub);
    fs.mkdirSync(abs, { recursive: true });
    return abs;
  });
}

export function buildCellImmutablePaths(
  repoRoot: string,
  config: AutoDevConfig,
  role: WorkerRole,
): string[] {
  const ownCellDir = resolveCellDir(repoRoot, config, role);
  const immutable = config.immutableCellSubpaths.map((sub) => path.join(ownCellDir, sub));

  for (const otherRole of ["pm", "dev", "qa"] as WorkerRole[]) {
    if (otherRole !== role) {
      immutable.push(resolveCellDir(repoRoot, config, otherRole));
    }
  }
  return immutable;
}

export function selectDefaultSessionMode(
  role: WorkerRole,
  reworkRound: number,
  explicitMode?: SessionMode,
  resumeSessionDir?: string,
): SessionMode {
  if (resumeSessionDir) return "resume";
  if (explicitMode) return explicitMode;
  if (role === "qa") return "new";
  if (role === "dev") {
    // Round 1 reuses code context; Round >= 2 resets to break fixation / mental ruts!
    return reworkRound === 1 ? "resume" : "new";
  }
  // PM: reuse on same-task clarification/rework, fresh on initial discovery
  return reworkRound > 0 ? "resume" : "new";
}

export interface WorkerManagerOptions {
  hubInternalUrl?: string;
  hubInternalToken?: string;
  maxRecentSnapshots?: number;
}

export class WorkerManager extends EventEmitter {
  private repoRoot: string;
  private config: AutoDevConfig;
  private store: TaskStore;
  private worktrees: WorktreeManager;
  private hubInternalUrl?: string;
  private hubInternalToken?: string;
  private maxRecentSnapshots: number;
  private activeRuns = new Map<string, ActiveRun>();
  private recentSnapshots = new Map<string, WorkerProgressSnapshot>();

  constructor(
    repoRoot: string,
    config: AutoDevConfig,
    store: TaskStore,
    worktrees: WorktreeManager,
    options?: WorkerManagerOptions,
  ) {
    super();
    this.repoRoot = path.resolve(repoRoot);
    this.config = config;
    this.store = store;
    this.worktrees = worktrees;
    this.hubInternalUrl = options?.hubInternalUrl;
    this.hubInternalToken = options?.hubInternalToken;
    this.maxRecentSnapshots = options?.maxRecentSnapshots ?? 200;
  }

  setHubInternalUrl(url: string, token?: string): void {
    this.hubInternalUrl = url;
    if (token !== undefined) {
      this.hubInternalToken = token;
    }
  }

  listActiveRuns(): Array<{ runId: string; taskId: string; role: WorkerRole }> {
    return Array.from(this.activeRuns.values()).map(({ runId, taskId, role }) => ({
      runId,
      taskId,
      role,
    }));
  }

  listActiveWorkers(): WorkerProgressSnapshot[] {
    return Array.from(this.activeRuns.values()).map((r) => this.toSnapshot(r, "running"));
  }

  inspectWorker(runId: string): WorkerProgressSnapshot | null {
    const active = this.activeRuns.get(runId);
    if (active) return this.toSnapshot(active, "running");
    return this.recentSnapshots.get(runId) ?? null;
  }

  async waitForRun(runId: string): Promise<WorkerRunResult> {
    const active = this.activeRuns.get(runId);
    if (!active) {
      throw new Error(`No active worker run found for ${runId}`);
    }
    return active.completionPromise;
  }

  async steerWorker(runId: string, instruction: string): Promise<{ ok: boolean; error?: string }> {
    const active = this.activeRuns.get(runId);
    if (!active) return { ok: false, error: `No active worker run found for ${runId}` };
    const res = await active.client.steer(instruction);
    this.store.appendLedger(active.taskId, "leader", "worker_steered", {
      runId,
      role: active.role,
      instruction,
    });
    return { ok: res.success, error: res.error };
  }

  async abortWorker(runId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
    const active = this.activeRuns.get(runId);
    if (!active) return { ok: false, error: `No active worker run found for ${runId}` };
    active.abortedByLeader = true;
    try {
      await active.client.abort();
    } catch {
      // ignore if already exiting
    }
    await active.client.stop();
    this.store.appendLedger(active.taskId, "leader", "worker_aborted", {
      runId,
      role: active.role,
      reason,
    });
    return { ok: true };
  }

  async stopAll(): Promise<void> {
    const runs = Array.from(this.activeRuns.values());
    await Promise.all(
      runs.map(async (r) => {
        r.abortedByLeader = true;
        await r.client.stop().catch(() => {});
      }),
    );
  }

  dispatchAsync(request: DispatchWorkerRequest): DispatchAsyncAck {
    const { ack } = this.launchWorker(request);
    return ack;
  }

  async dispatch(request: DispatchWorkerRequest): Promise<WorkerRunResult> {
    const { completionPromise } = this.launchWorker(request);
    return completionPromise;
  }

  private launchWorker(request: DispatchWorkerRequest): {
    ack: DispatchAsyncAck;
    completionPromise: Promise<WorkerRunResult>;
  } {
    const startedAtMs = Date.now();
    const startedAtIso = new Date(startedAtMs).toISOString();
    const manifest = this.store.getTask(request.taskId);
    const runId = `${request.role}-${startedAtMs}-${crypto.randomBytes(2).toString("hex")}`;
    const budget: BudgetConfig = {
      ...this.config.budgets[request.role],
      ...(request.budgetOverride ?? {}),
    };

    const sessionMode = selectDefaultSessionMode(
      request.role,
      manifest.reworkRound,
      request.sessionMode,
      request.resumeSessionDir,
    );

    const { cwd, guardPolicy, expectedCommitSha, devWorktreePath, qaWorktreePath, evolutionPaths } =
      this.prepareIsolation(request, manifest.baseBranch, manifest.latestCommitSha);

    const expectedOutputDir = this.store.getArtifactDir(request.taskId, request.role);
    const workOrder: WorkOrder = {
      runId,
      taskId: request.taskId,
      role: request.role,
      objective: request.objective,
      instructions: request.instructions,
      inputArtifactPaths: request.inputArtifactPaths ?? [],
      expectedOutputDir,
      commitSha: expectedCommitSha,
      reworkRound: manifest.reworkRound,
      sessionMode,
      injectedAnswer: request.injectedAnswer,
      createdAt: startedAtIso,
    };

    const workOrderPath = path.join(this.store.getWorkOrdersDir(request.taskId), `${runId}.json`);
    fs.writeFileSync(workOrderPath, JSON.stringify(workOrder, null, 2) + "\n", "utf8");

    const sessionBaseDir = this.store.getSessionDir(request.taskId, request.role);
    const priorSessionDir = manifest.lastSessionDirs?.[request.role];
    const reusingPriorSession =
      !request.resumeSessionDir &&
      sessionMode === "resume" &&
      Boolean(priorSessionDir && fs.existsSync(priorSessionDir));

    const sessionDir = request.resumeSessionDir
      ? path.resolve(request.resumeSessionDir)
      : reusingPriorSession
        ? path.resolve(priorSessionDir!)
        : path.join(sessionBaseDir, runId);
    const continueSession = Boolean(request.resumeSessionDir) || reusingPriorSession;
    fs.mkdirSync(sessionDir, { recursive: true });

    this.store.updateTask(request.taskId, (m) => {
      m.lastSessionDirs = { ...(m.lastSessionDirs ?? {}), [request.role]: sessionDir };
    });

    const logPath = path.join(this.store.getLogsDir(request.taskId), `${runId}.jsonl`);
    const cellDir = resolveCellDir(this.repoRoot, this.config, request.role);
    const agentConfigDir = path.join(cellDir, ".pi");
    const piArgs = this.buildPiArgs(request.role, sessionDir, continueSession);

    const hubUrl = this.hubInternalUrl ?? process.env.AUTODEV_HUB_INTERNAL_URL;
    const hubToken = this.hubInternalToken ?? process.env.AUTODEV_HUB_INTERNAL_TOKEN;
    const client = new PiRpcClient({
      command: this.config.piCommand,
      args: piArgs,
      cwd,
      env: {
        PI_CODING_AGENT_DIR: agentConfigDir,
        AUTODEV_REPO_ROOT: this.repoRoot,
        AUTODEV_CELL_DIR: cellDir,
        AUTODEV_TASK_ID: request.taskId,
        AUTODEV_RUN_ID: runId,
        AUTODEV_ROLE: request.role,
        AUTODEV_SESSION_DIR: sessionDir,
        AUTODEV_CONTINUE_SESSION: continueSession ? "1" : "0",
        AUTODEV_WORK_ORDER_PATH: workOrderPath,
        AUTODEV_GUARD_POLICY: JSON.stringify(guardPolicy),
        AUTODEV_MAX_QUESTIONS_PER_RUN: String(this.config.workerComm.maxQuestionsPerRun),
        AUTODEV_FAST_PATH_TIMEOUT_SEC: String(this.config.workerComm.fastPathTimeoutSec),
        ...(hubUrl ? { AUTODEV_HUB_INTERNAL_URL: hubUrl } : {}),
        ...(hubToken ? { AUTODEV_HUB_INTERNAL_TOKEN: hubToken } : {}),
      },
    });

    let resolveCompletion!: (result: WorkerRunResult) => void;
    const completionPromise = new Promise<WorkerRunResult>((resolve) => {
      resolveCompletion = resolve;
    });

    const activeRun: ActiveRun = {
      runId,
      taskId: request.taskId,
      role: request.role,
      client,
      abortedByLeader: false,
      startedAtMs,
      startedAtIso,
      turns: 0,
      toolCalls: 0,
      lastEventType: "starting",
      lastTextPreview: "",
      sessionDir,
      logPath,
      completionPromise,
    };
    this.activeRuns.set(runId, activeRun);

    this.store.appendLedger(request.taskId, "leader", "worker_dispatched", {
      runId,
      role: request.role,
      cellDir,
      cwd,
      sessionMode,
      sessionDir,
      mode: request.mode ?? "sync",
      workOrderPath,
    });

    void this.runWorkerLifecycle({
      activeRun,
      request,
      workOrder,
      workOrderPath,
      cwd,
      evolutionPaths,
      budget,
      manifest,
      devWorktreePath,
      qaWorktreePath,
      expectedCommitSha,
    }).then((result) => {
      resolveCompletion(result);
    });

    return {
      ack: {
        runId,
        taskId: request.taskId,
        role: request.role,
        status: "running",
        sessionDir,
        logPath,
      },
      completionPromise,
    };
  }

  private async runWorkerLifecycle(ctx: {
    activeRun: ActiveRun;
    request: DispatchWorkerRequest;
    workOrder: WorkOrder;
    workOrderPath: string;
    cwd: string;
    evolutionPaths: string[];
    budget: BudgetConfig;
    manifest: ReturnType<TaskStore["getTask"]>;
    devWorktreePath?: string;
    qaWorktreePath?: string;
    expectedCommitSha?: string;
  }): Promise<WorkerRunResult> {
    const {
      activeRun,
      request,
      workOrder,
      workOrderPath,
      cwd,
      evolutionPaths,
      budget,
      manifest,
      devWorktreePath,
      qaWorktreePath,
      expectedCommitSha,
    } = ctx;

    const { client, runId, logPath, sessionDir } = activeRun;
    const logStream = fs.createWriteStream(logPath, { flags: "a" });

    let contractRetries = 0;
    let budgetExceeded = false;
    let budgetReason = "";

    client.on("event", (event: PiRpcEvent) => {
      logStream.write(JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
      activeRun.lastEventType = event.type;
      if (event.type === "turn_start") activeRun.turns += 1;
      if (event.type === "tool_execution_start") {
        activeRun.toolCalls += 1;
        if (typeof event.toolName === "string") activeRun.lastToolName = event.toolName;
      }
      if (event.type === "message_update") {
        const sub = event.assistantMessageEvent as Record<string, unknown> | undefined;
        if (sub?.type === "text_delta" && typeof sub.delta === "string") {
          activeRun.lastTextPreview = (activeRun.lastTextPreview + sub.delta).slice(-240);
        }
      }

      if (!budgetExceeded && activeRun.turns > budget.maxTurns) {
        budgetExceeded = true;
        budgetReason = `Exceeded maxTurns (${budget.maxTurns})`;
        void client.abort().catch(() => {});
      } else if (!budgetExceeded && activeRun.toolCalls > budget.maxToolCalls) {
        budgetExceeded = true;
        budgetReason = `Exceeded maxToolCalls (${budget.maxToolCalls})`;
        void client.abort().catch(() => {});
      }

      this.emit("worker_progress", this.toSnapshot(activeRun, "running"));
    });

    client.on("stderr", (text: string) => {
      logStream.write(JSON.stringify({ ts: new Date().toISOString(), type: "stderr", text }) + "\n");
    });

    let stopReason: WorkerRunResult["stopReason"] = "completed";
    let suspendedQuestionId: string | undefined;
    let escalatedDecisionId: string | undefined;
    let gateResult: ContractGateResult = {
      ok: false,
      errors: [],
      artifactPaths: [],
      summary: "",
    };

    const suspensionMarkerPath = path.join(
      this.store.getWorkOrdersDir(request.taskId),
      `${runId}.suspended.json`,
    );

    try {
      client.start();
      const promptText = this.buildWorkOrderPrompt(workOrder, workOrderPath, cwd, evolutionPaths);
      const waitEnd = client.waitForAgentEnd(budget.maxDurationSec * 1000);
      waitEnd.catch(() => {});
      await client.prompt(promptText);
      await waitEnd;

      if (activeRun.abortedByLeader) {
        stopReason = "aborted";
      } else if (budgetExceeded) {
        stopReason = "budget_exceeded";
      } else if (fs.existsSync(suspensionMarkerPath)) {
        // Worker cleanly suspended waiting for human decision -> skip ContractGate!
        const marker = JSON.parse(fs.readFileSync(suspensionMarkerPath, "utf8")) as {
          questionId?: string;
          decisionId?: string;
          reason?: string;
        };
        stopReason = "suspended_for_human";
        suspendedQuestionId = marker.questionId;
        escalatedDecisionId = marker.decisionId;
        gateResult.summary = `Suspended cleanly awaiting human answer for ${marker.questionId ?? "question"} (${marker.reason ?? "human decision"}). Session preserved at ${sessionDir}.`;
      } else {
        for (let attempt = 0; attempt <= this.config.maxContractGateRetries; attempt++) {
          if (activeRun.abortedByLeader) {
            stopReason = "aborted";
            break;
          }
          if (budgetExceeded) {
            stopReason = "budget_exceeded";
            break;
          }

          gateResult = evaluateContractGate({
            taskId: request.taskId,
            role: request.role,
            pmDir: manifest.artifacts.pmDir,
            devDir: manifest.artifacts.devDir,
            qaDir: manifest.artifacts.qaDir,
            devWorktreePath,
            qaWorktreePath,
            expectedBaseBranch: manifest.baseBranch,
            expectedCommitSha,
            productRoot: this.config.productRoot,
            protectedControlPlanePaths: this.config.protectedControlPlanePaths,
            worktreeManager: this.worktrees,
          });

          if (gateResult.ok) {
            stopReason = "completed";
            break;
          }

          if (attempt < this.config.maxContractGateRetries) {
            contractRetries += 1;
            this.store.appendLedger(request.taskId, "harness", "contract_gate_retry", {
              runId,
              role: request.role,
              attempt: attempt + 1,
              errors: gateResult.errors,
            });
            const repairWait = client.waitForAgentEnd(Math.min(budget.maxDurationSec * 1000, 180_000));
            repairWait.catch(() => {});
            await client.followUp(
              [
                "Output Contract Gate validation failed. Fix ALL of the following issues before finishing:",
                ...gateResult.errors.map((e, i) => `${i + 1}. ${e}`),
              ].join("\n"),
            );
            await repairWait;
            if (activeRun.abortedByLeader) {
              stopReason = "aborted";
              break;
            }
            if (budgetExceeded) {
              stopReason = "budget_exceeded";
              break;
            }
          } else {
            stopReason = "contract_failed";
          }
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      if (activeRun.abortedByLeader) {
        stopReason = "aborted";
      } else if (budgetExceeded) {
        stopReason = "budget_exceeded";
      } else if (msg.includes("Timed out")) {
        stopReason = "timeout";
      } else {
        stopReason = "process_error";
      }
      gateResult.errors.push(budgetReason || msg);
    } finally {
      this.activeRuns.delete(runId);
      await client.stop();
      logStream.end();
    }

    if (request.role === "dev" && stopReason === "completed" && gateResult.ok && gateResult.commitSha) {
      this.store.updateTask(request.taskId, (m) => {
        m.latestCommitSha = gateResult.commitSha;
      });
    }

    const result: WorkerRunResult = {
      runId,
      taskId: request.taskId,
      role: request.role,
      success: stopReason === "completed" && gateResult.ok,
      stopReason,
      summary:
        stopReason === "completed" || stopReason === "suspended_for_human"
          ? gateResult.summary
          : `${request.role.toUpperCase()} stopped (${stopReason}): ${gateResult.errors.join("; ") || budgetReason}`,
      artifactPaths: gateResult.artifactPaths,
      validationErrors: gateResult.errors,
      commitSha: gateResult.commitSha,
      verdict: gateResult.verdict,
      suspendedQuestionId,
      escalatedDecisionId,
      resumeSessionDir: sessionDir,
      logPath,
      metrics: {
        durationMs: Date.now() - activeRun.startedAtMs,
        turns: activeRun.turns,
        toolCalls: activeRun.toolCalls,
        contractRetries,
      },
    };

    const finalStatus =
      stopReason === "completed"
        ? "completed"
        : stopReason === "suspended_for_human"
          ? "suspended_for_human"
          : "failed";
    this.recentSnapshots.set(runId, this.toSnapshot(activeRun, finalStatus));
    while (this.recentSnapshots.size > this.maxRecentSnapshots) {
      const oldestKey = this.recentSnapshots.keys().next().value;
      if (!oldestKey) break;
      this.recentSnapshots.delete(oldestKey);
    }

    this.store.appendLedger(
      request.taskId,
      request.role,
      stopReason === "suspended_for_human" ? "worker_suspended" : "worker_completed",
      {
        runId,
        success: result.success,
        stopReason: result.stopReason,
        commitSha: result.commitSha,
        verdict: result.verdict,
        suspendedQuestionId,
        escalatedDecisionId,
        resumeSessionDir: sessionDir,
        metrics: result.metrics,
      },
    );

    this.emit("worker_finished", result);
    return result;
  }

  private toSnapshot(
    run: ActiveRun,
    status: WorkerProgressSnapshot["status"],
  ): WorkerProgressSnapshot {
    return {
      runId: run.runId,
      taskId: run.taskId,
      role: run.role,
      status,
      startedAt: run.startedAtIso,
      elapsedMs: Date.now() - run.startedAtMs,
      turns: run.turns,
      toolCalls: run.toolCalls,
      lastEventType: run.lastEventType,
      lastToolName: run.lastToolName,
      lastTextPreview: run.lastTextPreview,
      sessionDir: run.sessionDir,
      logPath: run.logPath,
    };
  }

  private prepareIsolation(
    request: DispatchWorkerRequest,
    baseBranch: string,
    latestCommitSha?: string,
  ): {
    cwd: string;
    guardPolicy: PathGuardPolicy;
    expectedCommitSha?: string;
    devWorktreePath?: string;
    qaWorktreePath?: string;
    evolutionPaths: string[];
  } {
    const pmDir = this.store.getArtifactDir(request.taskId, "pm");
    const devDir = this.store.getArtifactDir(request.taskId, "dev");
    const qaDir = this.store.getArtifactDir(request.taskId, "qa");
    const evolutionPaths = buildCellEvolutionAllowlist(this.repoRoot, this.config, request.role);
    const immutablePaths = buildCellImmutablePaths(this.repoRoot, this.config, request.role);

    if (request.role === "pm") {
      return {
        cwd: pmDir,
        evolutionPaths,
        guardPolicy: {
          role: "pm",
          cwd: pmDir,
          repoRoot: this.repoRoot,
          writeAllowlist: [pmDir, ...evolutionPaths],
          immutablePaths,
          protectedControlPlanePaths: this.config.protectedControlPlanePaths,
          readonlyPaths: [path.join(this.repoRoot, this.config.productRoot)],
          allowBash: false,
        },
      };
    }

    if (request.role === "dev") {
      const wt = this.worktrees.ensureDevWorktree(request.taskId, baseBranch);
      const productWriteDir = path.join(wt.path, this.config.productRoot);
      fs.mkdirSync(productWriteDir, { recursive: true });
      return {
        cwd: wt.path,
        devWorktreePath: wt.path,
        evolutionPaths,
        guardPolicy: {
          role: "dev",
          cwd: wt.path,
          repoRoot: this.repoRoot,
          worktreeRoot: wt.path,
          writeAllowlist: [productWriteDir, devDir, ...evolutionPaths],
          immutablePaths,
          protectedControlPlanePaths: this.config.protectedControlPlanePaths,
          readonlyPaths: [pmDir, qaDir],
          allowBash: true,
        },
      };
    }

    const targetSha = request.commitSha ?? latestCommitSha;
    if (!targetSha) {
      throw new Error(`Cannot dispatch QA for ${request.taskId}: no delivered commitSha available`);
    }
    const qaWt = this.worktrees.ensureQaWorktree(request.taskId, targetSha);
    const qaSandbox = this.worktrees.getQaSandboxPath(request.taskId);
    return {
      cwd: qaWt.path,
      qaWorktreePath: qaWt.path,
      expectedCommitSha: qaWt.commitSha,
      evolutionPaths,
      guardPolicy: {
        role: "qa",
        cwd: qaWt.path,
        repoRoot: this.repoRoot,
        worktreeRoot: qaWt.path,
        writeAllowlist: [qaDir, qaSandbox, ...evolutionPaths],
        immutablePaths,
        protectedControlPlanePaths: this.config.protectedControlPlanePaths,
        readonlyPaths: [qaWt.path, path.join(this.repoRoot, this.config.productRoot), pmDir, devDir],
        allowBash: true,
      },
    };
  }

  private buildPiArgs(role: WorkerRole, sessionDir: string, continueSession: boolean): string[] {
    const args: string[] = [
      "--mode",
      "rpc",
      "--approve",
      "--session-dir",
      sessionDir,
      "-e",
      PATH_GUARD_EXT_PATH,
      "-e",
      WORKER_COMM_EXT_PATH,
    ];

    if (continueSession) {
      args.push("--continue");
    }

    if (role === "pm") {
      args.push("--tools", "read,write,edit");
    } else {
      args.push("--tools", "read,write,edit,bash");
    }

    const model = this.config.models[role];
    if (model && model.trim().length > 0) {
      args.push("--model", model.trim());
    }

    return args;
  }

  private buildWorkOrderPrompt(
    workOrder: WorkOrder,
    workOrderPath: string,
    cwd: string,
    evolutionPaths: string[],
  ): string {
    return [
      `# AutoDev Work Order (${workOrder.runId})`,
      `- Task ID: ${workOrder.taskId}`,
      `- Cell Role: ${this.config.cellDirs[workOrder.role]}/ (${workOrder.role.toUpperCase()})`,
      `- Rework Round: ${workOrder.reworkRound}`,
      `- Session Mode: ${workOrder.sessionMode}`,
      `- Working Directory: ${cwd}`,
      `- Output Artifacts Directory: ${workOrder.expectedOutputDir}`,
      `- Work Order JSON: ${workOrderPath}`,
      workOrder.commitSha ? `- Target Commit SHA: ${workOrder.commitSha}` : "",
      workOrder.inputArtifactPaths.length > 0
        ? `- Input Artifacts:\n${workOrder.inputArtifactPaths.map((p) => `  - ${p}`).join("\n")}`
        : "",
      `- Self-Evolution Zones (optional lessons/skills/proposals):\n${evolutionPaths.map((p) => `  - ${p}`).join("\n")}`,
      workOrder.injectedAnswer
        ? `\n## Clarification / Decision Answer (Resume Context)\n${workOrder.injectedAnswer}`
        : "",
      "",
      "## Objective",
      workOrder.objective,
      "",
      "## Detailed Instructions",
      workOrder.instructions,
      "",
      "## Communication & Output Contract",
      "- If you encounter a blocking business ambiguity or technical trade-off, call `ask_leader`. If it returns `suspended_for_human`, save your progress and finish cleanly so you can be resumed later.",
      "- Otherwise produce all required structured artifacts in the Output Artifacts Directory before finishing.",
    ]
      .filter(Boolean)
      .join("\n");
  }
}
