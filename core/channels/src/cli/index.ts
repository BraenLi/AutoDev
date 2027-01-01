#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAutoDevConfig, type FeishuChannelConfig } from "../../../contracts/src/index.ts";
import { EvolutionManager, TaskStore } from "../../../harness/src/index.ts";
import { LeaderHub } from "../../../hub/src/index.ts";
import { FeishuAdapter } from "../im/feishu-adapter.ts";
import { attachToLeaderHub } from "./attach-client.ts";

function printHelp(): void {
  console.log(`AutoDev CLI - Multi-Agent Autonomous R&D System (Scheme C: Root Autonomous Cells)

Usage:
  autodev cli                    Launch root Leader Pi CLI directly in interactive TUI (solo mode)
  autodev daemon start           Start single-authoritative Leader Hub (+ Feishu if enabled)
  autodev attach                 Attach terminal client to running Leader Hub
  autodev task list              List all AutoDev tasks and states
  autodev task show <TASK_ID>    Show detailed snapshot for a task
  autodev cell health            Show health metrics for PM/, Dev/, QA/ cells
  autodev cell proposals         List pending charter revision proposals across cells
`);
}

async function runSoloCli(repoRoot: string): Promise<void> {
  const config = loadAutoDevConfig(repoRoot);
  const leaderConfigDir = path.join(repoRoot, ".pi");
  const sessionDir = path.resolve(repoRoot, config.runtimeDir, "sessions", "leader");
  fs.mkdirSync(sessionDir, { recursive: true });

  const args = ["--approve", "--session-dir", sessionDir, "--tools", "read,write,edit"];
  if (config.models.leader && config.models.leader.trim().length > 0) {
    args.push("--model", config.models.leader.trim());
  }

  console.log(`[AutoDev] Starting Solo Leader Pi CLI (PI_CODING_AGENT_DIR=${leaderConfigDir})`);
  const child = spawn(config.piCommand, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: leaderConfigDir,
      AUTODEV_REPO_ROOT: repoRoot,
    },
  });

  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code && code !== 0) {
        process.exitCode = code;
      }
      resolve();
    });
  });
}

async function runDaemon(repoRoot: string): Promise<void> {
  const config = loadAutoDevConfig(repoRoot);
  const hub = new LeaderHub({ repoRoot, config });
  let feishu: FeishuAdapter | null = null;

  await hub.start();
  console.log(`[AutoDev] Leader Hub started (socket: ${hub.getSocketPath()})`);

  if (config.channels.feishu.enabled) {
    const feishuCfgPath = path.resolve(repoRoot, config.channels.feishu.configPath);
    if (!fs.existsSync(feishuCfgPath)) {
      console.warn(
        `[AutoDev] Feishu enabled in config/autodev.json but ${feishuCfgPath} not found. Copy config/feishu.example.json first.`,
      );
    } else {
      const feishuCfg = JSON.parse(fs.readFileSync(feishuCfgPath, "utf8")) as FeishuChannelConfig;
      feishu = new FeishuAdapter(feishuCfg);
      hub.registerSink(feishu);
      await feishu.start({
        onInbound: async (msg) => {
          await hub.submitInboundMessage(msg);
        },
        onDecisionResolution: async (resolution) => {
          await hub.submitDecisionResolution(resolution);
        },
      });
      console.log(
        `[AutoDev] Feishu adapter listening on port ${feishuCfg.webhookPort} (${feishuCfg.webhookPath}, ${feishuCfg.cardCallbackPath})`,
      );
    }
  }

  const shutdown = async () => {
    console.log("\n[AutoDev] Shutting down Leader Hub...");
    if (feishu) await feishu.stop();
    await hub.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(process.env.AUTODEV_REPO_ROOT ?? process.cwd());
  const [cmd, sub, arg] = process.argv.slice(2);

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "cli") {
    await runSoloCli(repoRoot);
    return;
  }

  if (cmd === "daemon" && sub === "start") {
    await runDaemon(repoRoot);
    return;
  }

  if (cmd === "attach") {
    const config = loadAutoDevConfig(repoRoot);
    const socketPath = path.resolve(repoRoot, config.runtimeDir, "leader.sock");
    await attachToLeaderHub(socketPath);
    return;
  }

  if (cmd === "task") {
    const config = loadAutoDevConfig(repoRoot);
    const store = new TaskStore(repoRoot, config.runtimeDir);
    if (sub === "list") {
      const tasks = store.listTasks();
      if (tasks.length === 0) {
        console.log("No tasks found.");
      } else {
        for (const t of tasks) {
          console.log(
            `${t.taskId}  [${t.state}]  rework=${t.reworkRound}/${t.maxReworkRounds}  ${t.title}`,
          );
        }
      }
      return;
    }
    if (sub === "show" && arg) {
      console.log(JSON.stringify(store.getTaskSnapshot(arg), null, 2));
      return;
    }
  }

  if (cmd === "cell") {
    const config = loadAutoDevConfig(repoRoot);
    const evolution = new EvolutionManager(repoRoot, config);
    if (sub === "health") {
      for (const h of evolution.getAllCellsHealth()) {
        const flag = h.needsPurification ? "NEEDS_PURIFICATION" : "HEALTHY";
        console.log(
          `${config.cellDirs[h.role]}/  [${flag}]  skills=${h.skillCount}  memory=${h.memoryFileCount} files (${h.memoryTotalBytes}B)  pendingProposals=${h.pendingProposalCount}`,
        );
      }
      return;
    }
    if (sub === "proposals") {
      const proposals = evolution.listProposals(undefined, "pending");
      if (proposals.length === 0) {
        console.log("No pending charter proposals.");
      } else {
        for (const p of proposals) {
          console.log(`${p.id}  [${p.role.toUpperCase()}]  ${p.title}`);
        }
      }
      return;
    }
  }

  printHelp();
  process.exitCode = 1;
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error(`[AutoDev Fatal] ${(err as Error).message}`);
    process.exit(1);
  });
}
