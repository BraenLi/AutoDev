import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export class WorktreeManager {
  private repoRoot: string;
  private workspacesRoot: string;

  constructor(repoRoot: string, runtimeDir = "runtime") {
    this.repoRoot = path.resolve(repoRoot);
    this.workspacesRoot = path.resolve(this.repoRoot, runtimeDir, "workspaces");
  }

  private git(args: string[], cwd = this.repoRoot): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  private refExists(ref: string): boolean {
    try {
      this.git(["rev-parse", "--verify", "--quiet", ref]);
      return true;
    } catch {
      return false;
    }
  }

  resolveBranchOrHead(preferredBranch: string): string {
    if (this.refExists(preferredBranch)) return preferredBranch;
    if (this.refExists("HEAD")) return this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
    throw new Error(`Git repository at ${this.repoRoot} has no commits yet.`);
  }

  getDevWorktreePath(taskId: string): string {
    return path.join(this.workspacesRoot, "dev", taskId);
  }

  getQaWorktreePath(taskId: string): string {
    return path.join(this.workspacesRoot, "qa", taskId);
  }

  getQaSandboxPath(taskId: string): string {
    const dir = path.join(this.workspacesRoot, "qa-runs", taskId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  resolveCommitSha(ref: string): string {
    return this.git(["rev-parse", "--verify", `${ref}^{commit}`]);
  }

  getMergeBase(baseRef: string, headRef: string): string {
    return this.git(["merge-base", baseRef, headRef]);
  }

  getCurrentBranch(cwd = this.repoRoot): string {
    return this.git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  }

  isAncestor(ancestorSha: string, descendantRef: string): boolean {
    try {
      this.git(["merge-base", "--is-ancestor", ancestorSha, descendantRef]);
      return true;
    } catch {
      return false;
    }
  }

  ensureDevWorktree(taskId: string, baseBranch: string): { path: string; branch: string; baseSha: string } {
    const worktreePath = this.getDevWorktreePath(taskId);
    const branch = `autodev/${taskId}`;
    const resolvedBase = this.resolveBranchOrHead(baseBranch);
    const baseSha = this.git(["rev-parse", resolvedBase]);

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    if (fs.existsSync(path.join(worktreePath, ".git"))) {
      let stableBaseSha = baseSha;
      try {
        stableBaseSha = this.getMergeBase(resolvedBase, this.resolveHeadSha(worktreePath));
      } catch {
        // fallback to tip of baseBranch
      }
      return { path: worktreePath, branch, baseSha: stableBaseSha };
    }

    if (this.refExists(`refs/heads/${branch}`)) {
      this.git(["worktree", "add", worktreePath, branch]);
      let stableBaseSha = baseSha;
      try {
        stableBaseSha = this.getMergeBase(resolvedBase, this.resolveHeadSha(worktreePath));
      } catch {
        // fallback
      }
      return { path: worktreePath, branch, baseSha: stableBaseSha };
    } else {
      this.git(["worktree", "add", "-b", branch, worktreePath, resolvedBase]);
    }

    return { path: worktreePath, branch, baseSha };
  }

  ensureQaWorktree(taskId: string, commitSha: string): { path: string; commitSha: string } {
    const worktreePath = this.getQaWorktreePath(taskId);
    const resolvedSha = this.git(["rev-parse", "--verify", `${commitSha}^{commit}`]);
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    if (fs.existsSync(path.join(worktreePath, ".git"))) {
      this.git(["checkout", "--detach", "--force", resolvedSha], worktreePath);
      this.git(["clean", "-fd"], worktreePath);
    } else {
      this.git(["worktree", "add", "--detach", worktreePath, resolvedSha]);
    }

    return { path: worktreePath, commitSha: resolvedSha };
  }

  resolveHeadSha(worktreePath: string): string {
    return this.git(["rev-parse", "HEAD"], worktreePath);
  }

  isWorktreeClean(worktreePath: string): { clean: boolean; dirtyFiles: string[] } {
    const status = this.git(["status", "--porcelain"], worktreePath);
    if (!status) return { clean: true, dirtyFiles: [] };
    return {
      clean: false,
      dirtyFiles: status.split("\n").map((line) => line.trim()).filter(Boolean),
    };
  }

  getChangedFilesBetween(baseSha: string, headSha: string): string[] {
    const out = this.git(["diff", "--name-only", `${baseSha}..${headSha}`]);
    if (!out) return [];
    return out.split("\n").map((f) => f.trim()).filter(Boolean);
  }

  commitExists(commitSha: string): boolean {
    return this.refExists(`${commitSha}^{commit}`);
  }

  mergeDevBranch(
    taskId: string,
    baseBranch: string,
    commitSha: string,
    options?: { cleanupWorktrees?: boolean },
  ): {
    ok: boolean;
    baseBranch: string;
    commitSha?: string;
    mergeCommitSha?: string;
    alreadyMerged?: boolean;
    error?: string;
  } {
    const resolvedBase = this.resolveBranchOrHead(baseBranch);
    if (!this.commitExists(commitSha)) {
      return { ok: false, baseBranch: resolvedBase, error: `Commit does not exist: ${commitSha}` };
    }

    const resolvedCommit = this.resolveCommitSha(commitSha);
    const devBranchRef = `refs/heads/autodev/${taskId}`;
    if (this.refExists(devBranchRef) && !this.isAncestor(resolvedCommit, devBranchRef)) {
      return {
        ok: false,
        baseBranch: resolvedBase,
        error: `Commit ${resolvedCommit.slice(0, 10)} is not on branch autodev/${taskId}`,
      };
    }

    const currentBranch = this.getCurrentBranch(this.repoRoot);
    if (currentBranch !== resolvedBase) {
      return {
        ok: false,
        baseBranch: resolvedBase,
        error: `Main repo is currently on "${currentBranch}", expected base branch "${resolvedBase}" before merging`,
      };
    }

    const trackedStatus = this.git(["status", "--porcelain", "--untracked-files=no"], this.repoRoot);
    if (trackedStatus) {
      return {
        ok: false,
        baseBranch: resolvedBase,
        error: `Main repo has uncommitted tracked changes; refuse to merge: ${trackedStatus.split("\n").slice(0, 5).join(", ")}`,
      };
    }

    let alreadyMerged = false;
    let mergeCommitSha: string;
    if (this.isAncestor(resolvedCommit, "HEAD")) {
      alreadyMerged = true;
      mergeCommitSha = this.resolveHeadSha(this.repoRoot);
    } else {
      try {
        this.git(
          ["merge", "--no-ff", resolvedCommit, "-m", `feat(product): release ${taskId}`],
          this.repoRoot,
        );
        mergeCommitSha = this.resolveHeadSha(this.repoRoot);
      } catch (err) {
        try {
          this.git(["merge", "--abort"], this.repoRoot);
        } catch {
          // ignore if no merge in progress
        }
        return {
          ok: false,
          baseBranch: resolvedBase,
          error: `Git merge failed for ${taskId}: ${(err as Error).message}`,
        };
      }
    }

    if (options?.cleanupWorktrees !== false) {
      this.cleanupTaskWorktrees(taskId);
    }

    return {
      ok: true,
      baseBranch: resolvedBase,
      commitSha: resolvedCommit,
      mergeCommitSha,
      alreadyMerged,
    };
  }

  cleanupTaskWorktrees(taskId: string): void {
    for (const wt of [this.getDevWorktreePath(taskId), this.getQaWorktreePath(taskId)]) {
      if (fs.existsSync(wt)) {
        try {
          this.git(["worktree", "remove", "--force", wt]);
        } catch {
          fs.rmSync(wt, { recursive: true, force: true });
        }
      }
    }
    try {
      this.git(["worktree", "prune"]);
    } catch {
      // ignore
    }
  }
}
