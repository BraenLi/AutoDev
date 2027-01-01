import fs from "node:fs";
import path from "node:path";

export type WorkerRole = "pm" | "dev" | "qa";
export type AgentRole = "leader" | WorkerRole;
export type ReleaseGateMode = "human_approval" | "pr_only" | "auto_merge";

export interface BudgetConfig {
  maxDurationSec: number;
  maxTurns: number;
  maxToolCalls: number;
}

export interface FeishuChannelConfig {
  appId: string;
  appSecret: string;
  verificationToken: string;
  encryptKey?: string;
  webhookPort: number;
  bindHost?: string;
  webhookPath: string;
  cardCallbackPath: string;
  allowedChatIds: string[];
  allowedOpenIds: string[];
  apiBaseUrl: string;
}

export interface PurificationThresholds {
  maxMemoryFiles: number;
  maxMemoryBytes: number;
}

export interface WorkerCommConfig {
  fastPathTimeoutSec: number;
  maxQuestionsPerRun: number;
}

export interface LeaderSessionConfig {
  maxTurnsBeforeRollover: number;
  maxCompletedTasksBeforeRollover: number;
}

export interface AutoDevConfig {
  version: string;
  piCommand: string;
  repoMode: "same-repo" | "external-repo";
  productRoot: string;
  baseBranch: string;
  cellDirs: Record<WorkerRole, string>;
  cellEvolutionSubdirs: Record<WorkerRole, string[]>;
  immutableCellSubpaths: string[];
  protectedControlPlanePaths: string[];
  runtimeDir: string;
  releaseGate: ReleaseGateMode;
  maxReworkRounds: number;
  maxContractGateRetries: number;
  purificationThresholds: PurificationThresholds;
  workerComm: WorkerCommConfig;
  leaderSession: LeaderSessionConfig;
  models: Record<AgentRole, string>;
  budgets: Record<WorkerRole, BudgetConfig>;
  channels: {
    cli: { enabled: boolean };
    feishu: { enabled: boolean; configPath: string };
  };
}

export const DEFAULT_AUTODEV_CONFIG: AutoDevConfig = {
  version: "2.0",
  piCommand: "pi",
  repoMode: "same-repo",
  productRoot: "product",
  baseBranch: "main",
  cellDirs: {
    pm: "PM",
    dev: "Dev",
    qa: "QA",
  },
  cellEvolutionSubdirs: {
    pm: [".pi/skills", "memory", "proposals"],
    dev: [".pi/skills", "memory", "proposals"],
    qa: [".pi/skills", "memory", "suites", "proposals"],
  },
  immutableCellSubpaths: [".pi/AGENTS.md", ".pi/settings.json", ".pi/extensions", ".pi/npm"],
  protectedControlPlanePaths: [
    ".pi",
    "core",
    "config",
    "docs",
    "package.json",
    "tsconfig.json",
  ],
  runtimeDir: "runtime",
  releaseGate: "human_approval",
  maxReworkRounds: 3,
  maxContractGateRetries: 2,
  purificationThresholds: {
    maxMemoryFiles: 20,
    maxMemoryBytes: 65536,
  },
  workerComm: {
    fastPathTimeoutSec: 45,
    maxQuestionsPerRun: 5,
  },
  leaderSession: {
    maxTurnsBeforeRollover: 80,
    maxCompletedTasksBeforeRollover: 5,
  },
  models: {
    leader: "",
    pm: "",
    dev: "",
    qa: "",
  },
  budgets: {
    pm: { maxDurationSec: 600, maxTurns: 30, maxToolCalls: 80 },
    dev: { maxDurationSec: 1800, maxTurns: 60, maxToolCalls: 200 },
    qa: { maxDurationSec: 1200, maxTurns: 40, maxToolCalls: 150 },
  },
  channels: {
    cli: { enabled: true },
    feishu: { enabled: false, configPath: "config/feishu.local.json" },
  },
};

export function loadAutoDevConfig(repoRoot: string): AutoDevConfig {
  const basePath = path.join(repoRoot, "config", "autodev.json");
  const localPath = path.join(repoRoot, "config", "autodev.local.json");

  let merged: AutoDevConfig = structuredClone(DEFAULT_AUTODEV_CONFIG);

  for (const cfgPath of [basePath, localPath]) {
    if (!fs.existsSync(cfgPath)) continue;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Partial<AutoDevConfig>;
    merged = {
      ...merged,
      ...raw,
      cellDirs: { ...merged.cellDirs, ...(raw.cellDirs ?? {}) },
      cellEvolutionSubdirs: {
        pm: raw.cellEvolutionSubdirs?.pm ?? merged.cellEvolutionSubdirs.pm,
        dev: raw.cellEvolutionSubdirs?.dev ?? merged.cellEvolutionSubdirs.dev,
        qa: raw.cellEvolutionSubdirs?.qa ?? merged.cellEvolutionSubdirs.qa,
      },
      purificationThresholds: {
        ...merged.purificationThresholds,
        ...(raw.purificationThresholds ?? {}),
      },
      workerComm: {
        ...merged.workerComm,
        ...(raw.workerComm ?? {}),
      },
      leaderSession: {
        ...merged.leaderSession,
        ...(raw.leaderSession ?? {}),
      },
      models: { ...merged.models, ...(raw.models ?? {}) },
      budgets: {
        pm: { ...merged.budgets.pm, ...(raw.budgets?.pm ?? {}) },
        dev: { ...merged.budgets.dev, ...(raw.budgets?.dev ?? {}) },
        qa: { ...merged.budgets.qa, ...(raw.budgets?.qa ?? {}) },
      },
      channels: {
        cli: { ...merged.channels.cli, ...(raw.channels?.cli ?? {}) },
        feishu: { ...merged.channels.feishu, ...(raw.channels?.feishu ?? {}) },
      },
    };
  }

  return merged;
}
