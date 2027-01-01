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
  { pattern: /\/etc\/passwd|~\/\.ssh|(?:^|[\s/'"`(=:;&|])\.env(?:$|[\s/'"`):;&|.])/, reason: "Accessing sensitive credential/system files is forbidden." },
  {
    pattern: /(>>?\s*\S*(AGENTS\.md|settings\.json)|\b(rm|mv|cp|sed\s+-i|perl\s+-pi|tee|touch|truncate|dd|ln|chmod|chown)\b[^;&|]*(AGENTS\.md|settings\.json))/,
    reason: "Mutating immutable cell charter (AGENTS.md / settings.json) via bash is forbidden; submit a proposal instead.",
  },
];

const QA_MUTATING_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\bgit\s+(commit|checkout|reset|revert|cherry-pick|apply|am|merge|rebase|clean|stash|rm|mv|add|switch|restore|tag)\b/,
    reason: "QA agent cannot mutate git repository state.",
  },
  {
    pattern: /\b(sed\s+-i|perl\s+-pi|tee|truncate|dd|chmod|chown)\b/,
    reason: "In-place shell file mutation is blocked for QA agent; write artifacts via write tool.",
  },
  {
    pattern: /\b(node|python3?|ruby|php)\s+-(e|c|r)\b[^;&|]*(writeFile|appendFile|rmSync|unlink|renameSync|mkdirSync|open\s*\([^)]*['"][wa])/,
    reason: "QA agent cannot mutate files via inline script interpreters.",
  },
];

const MUTATING_SHELL_VERB_RE =
  /\b(rm|mv|cp|sed\s+-i|perl\s+-pi|tee|touch|truncate|dd|ln|chmod|chown|install)\b/;
const INLINE_WRITE_RE =
  /\b(node|python3?|ruby|php|sh|bash|zsh)\s+-(e|c|r)\b/;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathTokenPattern(pathToken: string): string {
  const escaped = escapeRegex(pathToken.replace(/\\/g, "/").replace(/\/+$/, ""));
  return `(?:^|[\\s/'"\`(=:;&|])${escaped}(?:$|[\\s/'"\`):;&|])`;
}

function commandMutatesPathToken(command: string, pathToken: string): boolean {
  const cleanToken = pathToken.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleanToken) return false;
  const escaped = escapeRegex(cleanToken);

  // Redirection into the protected path (handles dot-prefixed paths like .pi)
  const redirectRe = new RegExp(`>>?\\s*['"]?\\S*${escaped}(?:$|[\\s/'"\`):;&|])`);
  if (redirectRe.test(command)) return true;

  // Mutating shell verb or inline interpreter referencing the protected path
  const tokenRe = new RegExp(buildPathTokenPattern(cleanToken));
  if (!tokenRe.test(command)) return false;

  const segments = command.split(/[;&|\n]+/);
  for (const seg of segments) {
    if (!tokenRe.test(seg)) continue;
    if (MUTATING_SHELL_VERB_RE.test(seg) || INLINE_WRITE_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

function collectBashProtectedTokens(paths: string[], repoRoot: string, cwd: string): string[] {
  const tokens = new Set<string>();
  const canonicalRoot = canonicalizePath(repoRoot, repoRoot);
  const canonicalCwd = canonicalizePath(cwd, cwd);

  for (const p of paths) {
    const clean = p.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!clean) continue;
    if (!path.isAbsolute(p)) {
      tokens.add(clean);
      continue;
    }
    const canonical = canonicalizePath(p, repoRoot);
    tokens.add(canonical);
    const relFromRoot = path.relative(canonicalRoot, canonical).replace(/\\/g, "/");
    if (relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot)) {
      tokens.add(relFromRoot);
    }
    const relFromCwd = path.relative(canonicalCwd, canonical).replace(/\\/g, "/");
    if (relFromCwd && !relFromCwd.startsWith("..") && !path.isAbsolute(relFromCwd)) {
      tokens.add(relFromCwd);
    }
  }
  return Array.from(tokens);
}

function hasDisallowedQaRedirection(command: string, policy: PathGuardPolicy): string | null {
  // Ignore fd duplication like 2>&1 and harmless /dev/null redirections
  const stripped = command
    .replace(/\b\d*>&\d+\b/g, "")
    .replace(/\b[012&]?>>?\s*\/dev\/null\b/g, "");

  const redirectRegex = />>?\s*(['"]?)([^\s;&|'"<>]+)\1/g;
  let match: RegExpExecArray | null;
  while ((match = redirectRegex.exec(stripped)) !== null) {
    const target = match[2];
    const canonical = canonicalizePath(target, policy.cwd);
    const allowed =
      canonical.startsWith("/tmp/") ||
      canonical.startsWith("/private/tmp/") ||
      policy.writeAllowlist.some((dir) =>
        isInsideDir(canonical, canonicalizePath(dir, policy.cwd)),
      );
    if (!allowed) {
      return target;
    }
  }
  return null;
}

function hasDisallowedQaFileMutation(command: string, policy: PathGuardPolicy): string | null {
  const segments = command.split(/[;&|\n]+/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    const match = trimmed.match(/^(?:env\s+)?(?:\/[\w/.-]*\/)?(rm|mv|cp|touch|ln)\s+(.+)$/);
    if (!match) continue;
    const args = match[2].split(/\s+/).filter((tok) => tok && !tok.startsWith("-"));
    const targetArgs = match[1] === "rm" || match[1] === "touch" ? args : args.slice(-1);
    for (const rawArg of targetArgs) {
      const cleaned = rawArg.replace(/^['"]|['"]$/g, "");
      if (!cleaned) continue;
      const canonical = canonicalizePath(cleaned, policy.cwd);
      const allowed =
        canonical.startsWith("/tmp/") ||
        canonical.startsWith("/private/tmp/") ||
        policy.writeAllowlist.some((dir) =>
          isInsideDir(canonical, canonicalizePath(dir, policy.cwd)),
        );
      if (!allowed) {
        return `${match[1]} ${cleaned}`;
      }
    }
  }
  return null;
}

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

      const badRedir = hasDisallowedQaRedirection(command, policy);
      if (badRedir) {
        return {
          block: true,
          reason: `PathGuard (qa): shell redirection to "${badRedir}" is outside QA writable directories.`,
        };
      }

      const badFileOp = hasDisallowedQaFileMutation(command, policy);
      if (badFileOp) {
        return {
          block: true,
          reason: `PathGuard (qa): mutating shell operation "${badFileOp}" is forbidden outside QA sandbox.`,
        };
      }
    }

    for (const protectedPath of policy.protectedControlPlanePaths) {
      if (commandMutatesPathToken(command, protectedPath)) {
        return {
          block: true,
          reason: `PathGuard (${policy.role}): bash command attempts to mutate protected control-plane path "${protectedPath}".`,
        };
      }
    }

    if (policy.immutablePaths && policy.immutablePaths.length > 0) {
      const immutableTokens = collectBashProtectedTokens(
        policy.immutablePaths,
        policy.repoRoot,
        policy.cwd,
      );
      for (const token of immutableTokens) {
        if (commandMutatesPathToken(command, token)) {
          return {
            block: true,
            reason: `PathGuard (${policy.role}): bash command attempts to mutate immutable cell path "${token}".`,
          };
        }
      }
    }

    if (policy.readonlyPaths && policy.readonlyPaths.length > 0) {
      const readonlyTokens = collectBashProtectedTokens(
        policy.readonlyPaths,
        policy.repoRoot,
        policy.cwd,
      );
      for (const token of readonlyTokens) {
        if (commandMutatesPathToken(command, token)) {
          return {
            block: true,
            reason: `PathGuard (${policy.role}): bash command attempts to mutate read-only path "${token}".`,
          };
        }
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
