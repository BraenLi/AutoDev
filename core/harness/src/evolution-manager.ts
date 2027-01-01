import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type AutoDevConfig,
  type CellHealth,
  type CharterProposal,
  type EvolutionLedgerEvent,
  type ProposalStatus,
  type PurificationResult,
  type WorkerRole,
} from "../../contracts/src/index.ts";
import type { PathGuardPolicy } from "./extensions/path-guard.ts";
import { PiRpcClient, type PiRpcEvent } from "./pi-rpc-client.ts";
import { withFileLock, writeFileAtomic } from "./state-machine.ts";
import {
  buildCellEvolutionAllowlist,
  buildCellImmutablePaths,
  PATH_GUARD_EXT_PATH,
  resolveCellDir,
} from "./worker-manager.ts";

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

export class EvolutionManager {
  private repoRoot: string;
  private config: AutoDevConfig;
  private evolutionDir: string;

  constructor(repoRoot: string, config: AutoDevConfig) {
    this.repoRoot = path.resolve(repoRoot);
    this.config = config;
    this.evolutionDir = path.resolve(this.repoRoot, config.runtimeDir, "evolution");
    fs.mkdirSync(this.evolutionDir, { recursive: true });
  }

  private getLedgerPath(): string {
    return path.join(this.evolutionDir, "evolution-ledger.jsonl");
  }

  appendLedger(
    role: WorkerRole,
    actor: EvolutionLedgerEvent["actor"],
    type: EvolutionLedgerEvent["type"],
    payload: Record<string, unknown>,
  ): EvolutionLedgerEvent {
    const ledgerPath = this.getLedgerPath();
    return withFileLock(ledgerPath, () => {
      let seq = 1;
      if (fs.existsSync(ledgerPath)) {
        const content = fs.readFileSync(ledgerPath, "utf8").trim();
        if (content) seq = content.split("\n").length + 1;
      }
      const event: EvolutionLedgerEvent = {
        seq,
        timestamp: new Date().toISOString(),
        role,
        actor,
        type,
        payload,
      };
      fs.appendFileSync(ledgerPath, JSON.stringify(event) + "\n", "utf8");
      return event;
    });
  }

  readLedger(): EvolutionLedgerEvent[] {
    const ledgerPath = this.getLedgerPath();
    if (!fs.existsSync(ledgerPath)) return [];
    return fs
      .readFileSync(ledgerPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as EvolutionLedgerEvent);
  }

  listProposals(role?: WorkerRole, status?: ProposalStatus): CharterProposal[] {
    const roles: WorkerRole[] = role ? [role] : ["pm", "dev", "qa"];
    const proposals: CharterProposal[] = [];

    for (const r of roles) {
      const proposalsDir = path.join(resolveCellDir(this.repoRoot, this.config, r), "proposals");
      if (!fs.existsSync(proposalsDir)) continue;
      for (const file of fs.readdirSync(proposalsDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(proposalsDir, file), "utf8"),
          ) as CharterProposal;
          if (!status || parsed.status === status) {
            proposals.push(parsed);
          }
        } catch {
          // ignore malformed non-proposal JSON
        }
      }
    }

    return proposals.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  }

  reviewProposal(
    role: WorkerRole,
    proposalId: string,
    decision: "approve" | "reject",
    reason: string,
    reviewer: "leader" | "human" = "leader",
  ): { ok: boolean; proposal?: CharterProposal; charterPath?: string; error?: string } {
    const cellDir = resolveCellDir(this.repoRoot, this.config, role);
    const proposalsDir = path.join(cellDir, "proposals");
    if (!fs.existsSync(proposalsDir)) {
      return { ok: false, error: `Proposals directory not found for role ${role}` };
    }

    let matchedPath = "";
    let proposal: CharterProposal | null = null;

    for (const file of fs.readdirSync(proposalsDir)) {
      if (!file.endsWith(".json")) continue;
      const fullPath = path.join(proposalsDir, file);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8")) as CharterProposal;
        if (parsed.id === proposalId) {
          matchedPath = fullPath;
          proposal = parsed;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!proposal || !matchedPath) {
      return { ok: false, error: `Proposal ${proposalId} not found in ${proposalsDir}` };
    }
    if (proposal.status !== "pending") {
      return { ok: false, error: `Proposal ${proposalId} is already ${proposal.status}` };
    }
    if (proposal.targetSubpath !== ".pi/AGENTS.md") {
      return {
        ok: false,
        error: `Proposal ${proposalId} has invalid targetSubpath "${String(proposal.targetSubpath)}"; only ".pi/AGENTS.md" is permitted`,
      };
    }
    if (!proposal.sectionHeading?.trim() || !proposal.proposedAddition?.trim()) {
      return {
        ok: false,
        error: `Proposal ${proposalId} must have non-empty sectionHeading and proposedAddition`,
      };
    }

    const now = new Date().toISOString();
    proposal.status = decision === "approve" ? "approved" : "rejected";
    proposal.reviewedAt = now;
    proposal.reviewedBy = reviewer;
    proposal.reviewReason = reason;

    let charterPath: string | undefined;
    if (decision === "approve") {
      charterPath = path.join(cellDir, ".pi", "AGENTS.md");
      if (!fs.existsSync(charterPath)) {
        return { ok: false, error: `Cell charter not found: ${charterPath}` };
      }
      const existing = fs.readFileSync(charterPath, "utf8").trimEnd();
      const safeHeading = proposal.sectionHeading.replace(/[\r\n]+/g, " ").trim();
      const block = [
        "",
        `## ${safeHeading} (${proposal.id})`,
        "",
        proposal.proposedAddition.trim(),
        "",
      ].join("\n");
      writeFileAtomic(charterPath, existing + "\n" + block);

      this.appendLedger(role, reviewer, "proposal_approved", {
        proposalId: proposal.id,
        title: proposal.title,
        reason,
        charterPath,
      });
    } else {
      this.appendLedger(role, reviewer, "proposal_rejected", {
        proposalId: proposal.id,
        title: proposal.title,
        reason,
      });
    }

    writeFileAtomic(matchedPath, JSON.stringify(proposal, null, 2) + "\n");
    return { ok: true, proposal, charterPath };
  }

  getCellHealth(role: WorkerRole): CellHealth {
    const cellDir = resolveCellDir(this.repoRoot, this.config, role);
    const charterPath = path.join(cellDir, ".pi", "AGENTS.md");
    const charterBytes = fs.existsSync(charterPath) ? fs.statSync(charterPath).size : 0;

    const skillsDir = path.join(cellDir, ".pi", "skills");
    const skillFiles = walkFiles(skillsDir).filter((f) => path.basename(f) === "SKILL.md");

    const memoryDir = path.join(cellDir, "memory");
    const memoryFiles = walkFiles(memoryDir).filter((f) => path.basename(f) !== "README.md");
    const memoryTotalBytes = memoryFiles.reduce((acc, f) => acc + fs.statSync(f).size, 0);

    const pendingProposals = this.listProposals(role, "pending");

    const reasons: string[] = [];
    if (memoryFiles.length > this.config.purificationThresholds.maxMemoryFiles) {
      reasons.push(
        `memoryFileCount (${memoryFiles.length}) exceeds threshold (${this.config.purificationThresholds.maxMemoryFiles})`,
      );
    }
    if (memoryTotalBytes > this.config.purificationThresholds.maxMemoryBytes) {
      reasons.push(
        `memoryTotalBytes (${memoryTotalBytes}) exceeds threshold (${this.config.purificationThresholds.maxMemoryBytes})`,
      );
    }

    return {
      role,
      cellDir,
      charterBytes,
      skillCount: skillFiles.length,
      memoryFileCount: memoryFiles.length,
      memoryTotalBytes,
      pendingProposalCount: pendingProposals.length,
      needsPurification: reasons.length > 0,
      reasons,
    };
  }

  getAllCellsHealth(): CellHealth[] {
    return (["pm", "dev", "qa"] as WorkerRole[]).map((role) => this.getCellHealth(role));
  }

  async dispatchPurification(role: WorkerRole, focus?: string): Promise<PurificationResult> {
    const before = this.getCellHealth(role);
    const cellDir = resolveCellDir(this.repoRoot, this.config, role);
    const runId = `purify-${role}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;

    const sessionDir = path.join(this.evolutionDir, "sessions", role, runId);
    const logsDir = path.join(this.evolutionDir, "logs");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const logPath = path.join(logsDir, `${runId}.jsonl`);
    const logStream = fs.createWriteStream(logPath, { flags: "a" });

    // Strict purification sandbox: ONLY this cell's evolution subdirs are writable; product/ & AGENTS.md are untouchable!
    const evolutionAllowlist = buildCellEvolutionAllowlist(this.repoRoot, this.config, role);
    const immutablePaths = buildCellImmutablePaths(this.repoRoot, this.config, role);
    const guardPolicy: PathGuardPolicy = {
      role,
      cwd: cellDir,
      repoRoot: this.repoRoot,
      writeAllowlist: evolutionAllowlist,
      immutablePaths,
      protectedControlPlanePaths: this.config.protectedControlPlanePaths,
      readonlyPaths: [path.join(this.repoRoot, this.config.productRoot)],
      allowBash: false,
    };

    const args = [
      "--mode",
      "rpc",
      "--approve",
      "--session-dir",
      sessionDir,
      "--tools",
      "read,write,edit",
      "-e",
      PATH_GUARD_EXT_PATH,
    ];
    const model = this.config.models[role];
    if (model && model.trim().length > 0) {
      args.push("--model", model.trim());
    }

    const client = new PiRpcClient({
      command: this.config.piCommand,
      args,
      cwd: cellDir,
      env: {
        PI_CODING_AGENT_DIR: path.join(cellDir, ".pi"),
        AUTODEV_REPO_ROOT: this.repoRoot,
        AUTODEV_CELL_DIR: cellDir,
        AUTODEV_ROLE: role,
        AUTODEV_RUN_ID: runId,
        AUTODEV_MODE: "purify",
        AUTODEV_GUARD_POLICY: JSON.stringify(guardPolicy),
      },
    });

    client.on("event", (event: PiRpcEvent) => {
      logStream.write(JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
    });

    let success = true;
    let errorMsg = "";

    try {
      client.start();
      const prompt = [
        `# Self-Purification Run (${runId})`,
        `- Cell: ${this.config.cellDirs[role]}/`,
        `- Writable Evolution Zones: ${evolutionAllowlist.join(", ")}`,
        focus ? `- Leader Focus: ${focus}` : "",
        "",
        "## Purification Goals",
        "1. Review all files in memory/ and .pi/skills/.",
        "2. Deduplicate overlapping lessons, remove stale one-off task notes, and condense verbose entries to prevent Context Rot.",
        "3. If any systemic improvement requires updating your immutable .pi/AGENTS.md charter, write a structured JSON proposal in proposals/ for Leader review.",
        "4. Do NOT modify product/ or immutable charter files.",
      ]
        .filter(Boolean)
        .join("\n");

      const waitEnd = client.waitForAgentEnd(300_000);
      waitEnd.catch(() => {});
      await client.prompt(prompt);
      await waitEnd;
    } catch (err) {
      success = false;
      errorMsg = (err as Error).message;
    } finally {
      await client.stop();
      logStream.end();
    }

    const after = this.getCellHealth(role);
    const summary = success
      ? `Purified ${this.config.cellDirs[role]}/: memory files ${before.memoryFileCount} -> ${after.memoryFileCount}, bytes ${before.memoryTotalBytes} -> ${after.memoryTotalBytes}.`
      : `Purification failed for ${this.config.cellDirs[role]}/: ${errorMsg}`;

    this.appendLedger(role, "leader", "purification_completed", {
      runId,
      success,
      beforeMemoryFiles: before.memoryFileCount,
      afterMemoryFiles: after.memoryFileCount,
      beforeMemoryBytes: before.memoryTotalBytes,
      afterMemoryBytes: after.memoryTotalBytes,
      focus,
    });

    return { role, runId, success, before, after, summary, logPath };
  }
}
