import type { BudgetConfig, WorkerRole } from "./config.ts";

export type SessionMode = "new" | "resume";

export type WorkerStopReason =
  | "completed"
  | "contract_failed"
  | "budget_exceeded"
  | "timeout"
  | "aborted"
  | "process_error";

export interface WorkOrder {
  runId: string;
  taskId: string;
  role: WorkerRole;
  objective: string;
  instructions: string;
  inputArtifactPaths: string[];
  expectedOutputDir: string;
  commitSha?: string;
  reworkRound: number;
  sessionMode: SessionMode;
  createdAt: string;
}

export interface WorkerMetrics {
  durationMs: number;
  turns: number;
  toolCalls: number;
  contractRetries: number;
}

export interface WorkerRunResult {
  runId: string;
  taskId: string;
  role: WorkerRole;
  success: boolean;
  stopReason: WorkerStopReason;
  summary: string;
  artifactPaths: string[];
  validationErrors: string[];
  commitSha?: string;
  verdict?: "PASS" | "CONDITIONAL_PASS" | "FAIL";
  logPath: string;
  metrics: WorkerMetrics;
}

export interface DispatchWorkerRequest {
  taskId: string;
  role: WorkerRole;
  objective: string;
  instructions: string;
  inputArtifactPaths?: string[];
  commitSha?: string;
  sessionMode?: SessionMode;
  budgetOverride?: Partial<BudgetConfig>;
}
