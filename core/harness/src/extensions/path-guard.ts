import fs from "node:fs";
import path from "node:path";

export interface PathGuardPolicy {
  role: "pm" | "dev" | "qa";
  cwd: string;
  repoRoot: string;
  worktreeRoot?: string;
  writeAllowlist: string[];
  protectedControlPlanePaths: string[];
  immutablePaths?: string[];
  readonlyPaths?: string[];
  allowBash: boolean;
}

export interface GuardDecision {
  block: boolean;
  reason?: string;
}

const DANGEROUS_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(\s|$)/, reason: "Root deletion is forbidden." },
  { pattern: /\bgit\s+push\s+.*(--force|-f)\b/, reason: "Force git push is forbidden." },
  { pattern: /\bgit\s+config\b/, reason: "Modifying git config is forbidden." },
  { pattern: /\/etc\/passwd|~\/\.ssh|\.env\b/, reason: "Accessing sensitive credential/system files is forbidden." },
  {
    pattern: /(>\s*\S*(AGENTS\.md|settings\.json)|\b(rm|mv|cp|sed\s+-i|tee)\b[^;&|]*(AGENTS\.md|settings\.json))/,
    reason: "Mutating immutable cell charter (AGENTS.md / settings.json) via bash is forbidden; submit a proposal instead.",
  },
];

const QA_MUTATING_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bgit\s+(commit|checkout|reset|revert|cherry-pick|apply|am|merge|rebase)\b/, reason: "QA agent cannot mutate git repository state." },
  { pattern: /\b(sed\s+-i|perl\s+-pi|tee\b)/, reason: "In-place shell file mutation is blocked for QA agent; write artifacts via write tool." },
];

function canonicalizePath(targetPath: string, baseDir: string): string {
  const abs = path.isAbsolute(targetPath) ? targetPath : path.resolve(baseDir, targetPath);
  const existingParent = findNearestExistingAncestor(abs);
  try {
    const realParent = fs.realpathSync(existingParent);
    const rel = path.relative(existingParent, abs);
    return path.resolve(realParent, rel);
  } catch {
    return path.normalize(abs);
  }
}

function findNearestExistingAncestor(target: string): string {
  let current = target;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function isInsideDir(targetPath: string, allowedDir: string): boolean {
  const rel = path.relative(allowedDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function matchesProtectedControlPlane(
  targetCanonical: string,
  roots: string[],
  protectedPaths: string[],
): string | null {
  for (const root of roots) {
    const canonicalRoot = canonicalizePath(root, root);
    for (const relProtected of protectedPaths) {
      const protectedAbs = canonicalizePath(path.join(canonicalRoot, relProtected), canonicalRoot);
      if (isInsideDir(targetCanonical, protectedAbs)) {
        return relProtected;
      }
    }
  }
  return null;
}

export function evaluateToolCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
  policy: PathGuardPolicy,
): GuardDecision {
  const args = input ?? {};

  if (toolName === "write" || toolName === "edit") {
    const rawPath = String(args.path ?? args.file_path ?? args.filePath ?? "");
    if (!rawPath) {
      return { block: true, reason: `PathGuard: missing target path for ${toolName}` };
    }

    const canonicalTarget = canonicalizePath(rawPath, policy.cwd);

    // 1. Immutable paths (own charter AGENTS.md/settings.json/extensions + sibling cells)
    if (policy.immutablePaths) {
      for (const imm of policy.immutablePaths) {
        const canonicalImm = canonicalizePath(imm, policy.repoRoot);
        if (isInsideDir(canonicalTarget, canonicalImm)) {
          return {
            block: true,
            reason: `PathGuard (${policy.role}): target "${rawPath}" is immutable (${imm}). Submit a charter proposal in proposals/ instead.`,
          };
        }
      }
    }

    // 2. AutoDev core control-plane paths (at repoRoot and worktreeRoot)
    const controlPlaneRoots = [policy.repoRoot];
    if (policy.worktreeRoot) controlPlaneRoots.push(policy.worktreeRoot);
    const controlPlaneMatch = matchesProtectedControlPlane(
      canonicalTarget,
      controlPlaneRoots,
      policy.protectedControlPlanePaths,
    );
    if (controlPlaneMatch) {
      return {
        block: true,
        reason: `PathGuard (${policy.role}): modifying AutoDev control-plane path "${controlPlaneMatch}" is strictly forbidden.`,
      };
    }

    // 3. Explicit read-only zones (e.g. QA business worktree, upstream artifacts)
    if (policy.readonlyPaths) {
      for (const ro of policy.readonlyPaths) {
        const canonicalRo = canonicalizePath(ro, policy.cwd);
        if (isInsideDir(canonicalTarget, canonicalRo)) {
          return {
            block: true,
            reason: `PathGuard (${policy.role}): target "${rawPath}" is inside a read-only workspace (${ro}).`,
          };
        }
      }
    }

    // 4. Must fall inside allowed task/evolution write allowlist
    const allowed = policy.writeAllowlist.some((dir) =>
      isInsideDir(canonicalTarget, canonicalizePath(dir, policy.cwd)),
    );
    if (!allowed) {
      return {
        block: true,
        reason: `PathGuard (${policy.role}): write/edit to "${rawPath}" is outside allowed write paths [${policy.writeAllowlist.join(", ")}].`,
      };
    }

    return { block: false };
  }

  if (toolName === "bash") {
    if (!policy.allowBash) {
      return {
        block: true,
        reason: `PathGuard (${policy.role}): bash execution is disabled for this role.`,
      };
    }

    const command = String(args.command ?? "");
    for (const rule of DANGEROUS_BASH_PATTERNS) {
      if (rule.pattern.test(command)) {
        return { block: true, reason: `PathGuard (${policy.role}): ${rule.reason}` };
      }
    }

    if (policy.role === "qa") {
      for (const rule of QA_MUTATING_BASH_PATTERNS) {
        if (rule.pattern.test(command)) {
          return { block: true, reason: `PathGuard (qa): ${rule.reason}` };
        }
      }
    }

    for (const protectedPath of policy.protectedControlPlanePaths) {
      const escaped = protectedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const writeToProtected = new RegExp(
        `(>\\s*\\S*${escaped}\\b|\\b(rm|mv|cp|sed\\s+-i|tee)\\b[^;&|]*\\b${escaped}\\b)`,
      );
      if (writeToProtected.test(command)) {
        return {
          block: true,
          reason: `PathGuard (${policy.role}): bash command attempts to mutate protected control-plane path "${protectedPath}".`,
        };
      }
    }

    return { block: false };
  }

  return { block: false };
}

interface PiExtensionLike {
  on(
    event: string,
    handler: (
      event: { toolName: string; input?: Record<string, unknown> },
      ctx?: unknown,
    ) => Promise<{ block: true; reason: string } | undefined> | { block: true; reason: string } | undefined,
  ): void;
}

export default function pathGuardExtension(pi: PiExtensionLike): void {
  const rawPolicy = process.env.AUTODEV_GUARD_POLICY;
  if (!rawPolicy) return;

  const policy = JSON.parse(rawPolicy) as PathGuardPolicy;

  pi.on("tool_call", async (event) => {
    const decision = evaluateToolCall(event.toolName, event.input, policy);
    if (decision.block) {
      return {
        block: true,
        reason: decision.reason ?? "Blocked by AutoDev PathGuard policy.",
      };
    }
    return undefined;
  });
}
