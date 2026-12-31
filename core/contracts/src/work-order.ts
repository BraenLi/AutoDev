import type { BudgetConfig, WorkerRole } from "./config.ts";

export type SessionMode = "new" | "resume";
export type DispatchMode = "async" | "sync";

export type WorkerStopReason =
  | "completed"
  | "suspended_for_human"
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
  injectedAnswer?: string;
  createdAt: string;
}

export interface WorkerMetrics {
  durationMs: number;
  turns: number;
  toolCalls: number;
  contractRetries: number;
}

export interface WorkerProgressSnapshot {
  runId: string;
  taskId: string;
  role: WorkerRole;
  status: "running" | "completed" | "suspended_for_human" | "failed";
  startedAt: string;
  elapsedMs: number;
  turns: number;
  toolCalls: number;
  lastEventType: string;
  lastToolName?: string;
  lastTextPreview: string;
  sessionDir: string;
  logPath: string;
}

export interface DispatchAsyncAck {
  runId: string;
  taskId: string;
  role: WorkerRole;
  status: "running";
  sessionDir: string;
  logPath: string;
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
  suspendedQuestionId?: string;
  escalatedDecisionId?: string;
  resumeSessionDir?: string;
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
  mode?: DispatchMode;
  resumeSessionDir?: string;
  injectedAnswer?: string;
  budgetOverride?: Partial<BudgetConfig>;
}
