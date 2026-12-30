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

  ensureDevWorktree(taskId: string, baseBranch: string): { path: string; branch: string; baseSha: string } {
    const worktreePath = this.getDevWorktreePath(taskId);
    const branch = `autodev/${taskId}`;
    const resolvedBase = this.resolveBranchOrHead(baseBranch);
    const baseSha = this.git(["rev-parse", resolvedBase]);

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    if (fs.existsSync(path.join(worktreePath, ".git"))) {
      return { path: worktreePath, branch, baseSha };
    }

    if (this.refExists(`refs/heads/${branch}`)) {
      this.git(["worktree", "add", worktreePath, branch]);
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
