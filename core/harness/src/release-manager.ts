import type { AutoDevConfig, ReleaseGateMode, TaskManifest } from "../../contracts/src/index.ts";
import type { TaskStore } from "./state-machine.ts";
import type { WorktreeManager } from "./worktree-manager.ts";

export interface ReleaseDeliveryRequest {
  taskId: string;
  confirmedByHuman?: boolean;
  cleanupWorktrees?: boolean;
  releaseGateOverride?: ReleaseGateMode;
}

export interface ReleaseDeliveryResult {
  ok: boolean;
  taskId: string;
  mode: ReleaseGateMode;
  commitSha?: string;
  mergeCommitSha?: string;
  baseBranch?: string;
  devBranch?: string;
  worktreesCleaned?: boolean;
  manifest?: TaskManifest;
  error?: string;
}

export function releaseTaskDelivery(
  store: TaskStore,
  worktrees: WorktreeManager,
  config: AutoDevConfig,
  request: ReleaseDeliveryRequest,
): ReleaseDeliveryResult {
  const mode = request.releaseGateOverride ?? config.releaseGate;
  const manifest = store.getTask(request.taskId);

  if (manifest.state !== "READY_TO_RELEASE") {
    return {
      ok: false,
      taskId: request.taskId,
      mode,
      error: `Task ${request.taskId} must be in READY_TO_RELEASE state before releasing (current: ${manifest.state})`,
    };
  }

  if (!manifest.latestCommitSha) {
    return {
      ok: false,
      taskId: request.taskId,
      mode,
      error: `Task ${request.taskId} has no verified latestCommitSha to release`,
    };
  }

  if (mode === "human_approval" && !request.confirmedByHuman) {
    return {
      ok: false,
      taskId: request.taskId,
      mode,
      error:
        "releaseGate is 'human_approval': request explicit human release confirmation first and pass confirmedByHuman=true after approval.",
    };
  }

  const shouldCleanup = request.cleanupWorktrees !== false;

  if (mode === "pr_only") {
    if (shouldCleanup) {
      worktrees.cleanupTaskWorktrees(request.taskId);
    }
    store.appendLedger(request.taskId, "leader", "task_released", {
      mode,
      commitSha: manifest.latestCommitSha,
      devBranch: manifest.devBranch,
      worktreesCleaned: shouldCleanup,
    });
    const completed = store.transitionTask(
      request.taskId,
      "COMPLETED",
      `Released branch ${manifest.devBranch} in pr_only mode`,
      "leader",
    );
    return {
      ok: true,
      taskId: request.taskId,
      mode,
      commitSha: manifest.latestCommitSha,
      baseBranch: manifest.baseBranch,
      devBranch: manifest.devBranch,
      worktreesCleaned: shouldCleanup,
      manifest: completed,
    };
  }

  const mergeRes = worktrees.mergeDevBranch(
    request.taskId,
    manifest.baseBranch,
    manifest.latestCommitSha,
    { cleanupWorktrees: shouldCleanup },
  );
  if (!mergeRes.ok) {
    return {
      ok: false,
      taskId: request.taskId,
      mode,
      commitSha: manifest.latestCommitSha,
      baseBranch: mergeRes.baseBranch,
      devBranch: manifest.devBranch,
      error: mergeRes.error,
    };
  }

  store.updateTask(request.taskId, (m) => {
    m.mergeCommitSha = mergeRes.mergeCommitSha;
  });
  store.appendLedger(request.taskId, "leader", "task_released", {
    mode,
    commitSha: mergeRes.commitSha,
    mergeCommitSha: mergeRes.mergeCommitSha,
    baseBranch: mergeRes.baseBranch,
    alreadyMerged: Boolean(mergeRes.alreadyMerged),
    worktreesCleaned: shouldCleanup,
  });
  const completed = store.transitionTask(
    request.taskId,
    "COMPLETED",
    `Merged ${manifest.devBranch} (${mergeRes.commitSha?.slice(0, 10)}) into ${mergeRes.baseBranch}`,
    "leader",
  );

  return {
    ok: true,
    taskId: request.taskId,
    mode,
    commitSha: mergeRes.commitSha,
    mergeCommitSha: mergeRes.mergeCommitSha,
    baseBranch: mergeRes.baseBranch,
    devBranch: manifest.devBranch,
    worktreesCleaned: shouldCleanup,
    manifest: completed,
  };
}
