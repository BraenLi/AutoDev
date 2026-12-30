import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AutoDevConfig,
  type BudgetConfig,
  type DispatchWorkerRequest,
  type SessionMode,
  type WorkerRole,
  type WorkerRunResult,
  type WorkOrder,
} from "../../contracts/src/index.ts";
import { evaluateContractGate } from "./contract-gate.ts";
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
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PATH_GUARD_EXT_PATH = path.resolve(THIS_DIR, "extensions", "path-guard.ts");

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

export class WorkerManager {
  private repoRoot: string;
  private config: AutoDevConfig;
  private store: TaskStore;
  private worktrees: WorktreeManager;
  private activeRuns = new Map<string, ActiveRun>();

  constructor(
    repoRoot: string,
    config: AutoDevConfig,
    store: TaskStore,
    worktrees: WorktreeManager,
  ) {
    this.repoRoot = path.resolve(repoRoot);
    this.config = config;
    this.store = store;
    this.worktrees = worktrees;
  }

  listActiveRuns(): Array<{ runId: string; taskId: string; role: WorkerRole }> {
    return Array.from(this.activeRuns.values()).map(({ runId, taskId, role }) => ({
      runId,
      taskId,
      role,
    }));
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

  async dispatch(request: DispatchWorkerRequest): Promise<WorkerRunResult> {
    const startedAt = Date.now();
    const manifest = this.store.getTask(request.taskId);
    const runId = `${request.role}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
    const budget: BudgetConfig = {
      ...this.config.budgets[request.role],
      ...(request.budgetOverride ?? {}),
    };

    const sessionMode: SessionMode =
      request.sessionMode ?? (request.role === "dev" && manifest.reworkRound > 0 ? "resume" : "new");

    const { cwd, guardPolicy, expectedCommitSha, devWorktreePath, evolutionPaths } =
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
      createdAt: new Date().toISOString(),
    };

    const workOrderPath = path.join(this.store.getWorkOrdersDir(request.taskId), `${runId}.json`);
    fs.writeFileSync(workOrderPath, JSON.stringify(workOrder, null, 2) + "\n", "utf8");

    const sessionBaseDir = this.store.getSessionDir(request.taskId, request.role);
    const sessionDir =
      sessionMode === "resume"
        ? path.join(sessionBaseDir, "persistent")
        : path.join(sessionBaseDir, runId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const logPath = path.join(this.store.getLogsDir(request.taskId), `${runId}.jsonl`);
    const logStream = fs.createWriteStream(logPath, { flags: "a" });

    // Scheme C: Root-level autonomous cell (<repoRoot>/<PM|Dev|QA>/.pi)
    const cellDir = resolveCellDir(this.repoRoot, this.config, request.role);
    const agentConfigDir = path.join(cellDir, ".pi");
    const piArgs = this.buildPiArgs(request.role, sessionDir);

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
        AUTODEV_WORK_ORDER_PATH: workOrderPath,
        AUTODEV_GUARD_POLICY: JSON.stringify(guardPolicy),
      },
    });

    const activeRun: ActiveRun = {
      runId,
      taskId: request.taskId,
      role: request.role,
      client,
      abortedByLeader: false,
    };
    this.activeRuns.set(runId, activeRun);

    let turns = 0;
    let toolCalls = 0;
    let contractRetries = 0;
    let budgetExceeded = false;
    let budgetReason = "";

    client.on("event", (event: PiRpcEvent) => {
      logStream.write(JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
      if (event.type === "turn_start") turns += 1;
      if (event.type === "tool_execution_start") toolCalls += 1;

      if (!budgetExceeded && turns > budget.maxTurns) {
        budgetExceeded = true;
        budgetReason = `Exceeded maxTurns (${budget.maxTurns})`;
        void client.abort().catch(() => {});
      } else if (!budgetExceeded && toolCalls > budget.maxToolCalls) {
        budgetExceeded = true;
        budgetReason = `Exceeded maxToolCalls (${budget.maxToolCalls})`;
        void client.abort().catch(() => {});
      }
    });

    client.on("stderr", (text: string) => {
      logStream.write(JSON.stringify({ ts: new Date().toISOString(), type: "stderr", text }) + "\n");
    });

    this.store.appendLedger(request.taskId, "leader", "worker_dispatched", {
      runId,
      role: request.role,
      cellDir,
      cwd,
      sessionMode,
      workOrderPath,
    });

    let stopReason: WorkerRunResult["stopReason"] = "completed";
    let gateResult = {
      ok: false,
      errors: [] as string[],
      artifactPaths: [] as string[],
      summary: "",
      commitSha: undefined as string | undefined,
      verdict: undefined as WorkerRunResult["verdict"],
    };

    try {
      client.start();
      const promptText = this.buildWorkOrderPrompt(workOrder, workOrderPath, cwd, evolutionPaths);
      const waitEnd = client.waitForAgentEnd(budget.maxDurationSec * 1000);
      await client.prompt(promptText);
      await waitEnd;

      if (activeRun.abortedByLeader) {
        stopReason = "aborted";
      } else if (budgetExceeded) {
        stopReason = "budget_exceeded";
      } else {
        for (let attempt = 0; attempt <= this.config.maxContractGateRetries; attempt++) {
          gateResult = evaluateContractGate({
            taskId: request.taskId,
            role: request.role,
            pmDir: manifest.artifacts.pmDir,
            devDir: manifest.artifacts.devDir,
            qaDir: manifest.artifacts.qaDir,
            devWorktreePath,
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
            await client.followUp(
              [
                "Output Contract Gate validation failed. Fix ALL of the following issues before finishing:",
                ...gateResult.errors.map((e, i) => `${i + 1}. ${e}`),
              ].join("\n"),
            );
            await repairWait;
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

    if (request.role === "dev" && gateResult.ok && gateResult.commitSha) {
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
        stopReason === "completed"
          ? gateResult.summary
          : `${request.role.toUpperCase()} stopped (${stopReason}): ${gateResult.errors.join("; ") || budgetReason}`,
      artifactPaths: gateResult.artifactPaths,
      validationErrors: gateResult.errors,
      commitSha: gateResult.commitSha,
      verdict: gateResult.verdict,
      logPath,
      metrics: {
        durationMs: Date.now() - startedAt,
        turns,
        toolCalls,
        contractRetries,
      },
    };

    this.store.appendLedger(request.taskId, request.role, "worker_completed", {
      runId,
      success: result.success,
      stopReason: result.stopReason,
      commitSha: result.commitSha,
      verdict: result.verdict,
      metrics: result.metrics,
    });

    return result;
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

    // QA role
    const targetSha = request.commitSha ?? latestCommitSha;
    if (!targetSha) {
      throw new Error(`Cannot dispatch QA for ${request.taskId}: no delivered commitSha available`);
    }
    const qaWt = this.worktrees.ensureQaWorktree(request.taskId, targetSha);
    const qaSandbox = this.worktrees.getQaSandboxPath(request.taskId);
    return {
      cwd: qaWt.path,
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

  private buildPiArgs(role: WorkerRole, sessionDir: string): string[] {
    const args: string[] = [
      "--mode",
      "rpc",
      "--approve",
      "--session-dir",
      sessionDir,
      "-e",
      PATH_GUARD_EXT_PATH,
    ];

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
      `- Working Directory: ${cwd}`,
      `- Output Artifacts Directory: ${workOrder.expectedOutputDir}`,
      `- Work Order JSON: ${workOrderPath}`,
      workOrder.commitSha ? `- Target Commit SHA: ${workOrder.commitSha}` : "",
      workOrder.inputArtifactPaths.length > 0
        ? `- Input Artifacts:\n${workOrder.inputArtifactPaths.map((p) => `  - ${p}`).join("\n")}`
        : "",
      `- Self-Evolution Zones (optional lessons/skills/proposals):\n${evolutionPaths.map((p) => `  - ${p}`).join("\n")}`,
      "",
      "## Objective",
      workOrder.objective,
      "",
      "## Detailed Instructions",
      workOrder.instructions,
      "",
      "## Mandatory Output Contract",
      "Produce all required structured artifacts for your role in the Output Artifacts Directory before finishing. The Harness Output Contract Gate will automatically validate your deliverables.",
    ]
      .filter(Boolean)
      .join("\n");
  }
}
