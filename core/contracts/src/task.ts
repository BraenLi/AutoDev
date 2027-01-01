import type { AgentRole, WorkerRole } from "./config.ts";

export type TaskState =
  | "INTAKE"
  | "DISCOVERY"
  | "DEVELOPMENT"
  | "ACCEPTANCE"
  | "REWORK"
  | "AWAITING_DECISION"
  | "READY_TO_RELEASE"
  | "COMPLETED"
  | "CANCELLED";

export const TASK_STATES: readonly TaskState[] = [
  "INTAKE",
  "DISCOVERY",
  "DEVELOPMENT",
  "ACCEPTANCE",
  "REWORK",
  "AWAITING_DECISION",
  "READY_TO_RELEASE",
  "COMPLETED",
  "CANCELLED",
] as const;

export const ALLOWED_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  INTAKE: ["DISCOVERY", "AWAITING_DECISION", "CANCELLED"],
  DISCOVERY: ["DEVELOPMENT", "AWAITING_DECISION", "CANCELLED"],
  DEVELOPMENT: ["ACCEPTANCE", "DISCOVERY", "AWAITING_DECISION", "CANCELLED"],
  ACCEPTANCE: ["READY_TO_RELEASE", "REWORK", "AWAITING_DECISION", "CANCELLED"],
  REWORK: ["DEVELOPMENT", "DISCOVERY", "AWAITING_DECISION", "CANCELLED"],
  AWAITING_DECISION: [
    "DISCOVERY",
    "DEVELOPMENT",
    "ACCEPTANCE",
    "READY_TO_RELEASE",
    "CANCELLED",
  ],
  READY_TO_RELEASE: ["COMPLETED", "AWAITING_DECISION", "REWORK", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
};

export interface ChannelSource {
  channel: "cli" | "feishu";
  chatId?: string;
  threadId?: string;
  senderId?: string;
}

export interface DecisionRecord {
  id: string;
  taskId: string;
  question: string;
  options: string[];
  contextRefs: string[];
  parentQuestionId?: string;
  status: "pending" | "resolved" | "cancelled";
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolvedChannel?: "cli" | "feishu";
  selectedOption?: string;
  comment?: string;
}

export type WorkerQuestionCategory =
  | "business_ambiguity"
  | "technical_tradeoff"
  | "scope_change"
  | "blocked_env";

export interface WorkerQuestionRecord {
  id: string;
  taskId: string;
  runId: string;
  role: "pm" | "dev" | "qa";
  question: string;
  category: WorkerQuestionCategory;
  blocking: boolean;
  options: string[];
  recommended?: string;
  contextRefs: string[];
  resumeSessionDir?: string;
  status: "pending" | "answered" | "escalated" | "resolved";
  createdAt: string;
  answeredAt?: string;
  answeredBy?: "leader" | "human";
  answer?: string;
  escalatedDecisionId?: string;
}

export interface TaskManifest {
  taskId: string;
  title: string;
  description: string;
  state: TaskState;
  previousState?: TaskState;
  baseBranch: string;
  devBranch: string;
  latestCommitSha?: string;
  mergeCommitSha?: string;
  lastSessionDirs?: Partial<Record<WorkerRole, string>>;
  reworkRound: number;
  maxReworkRounds: number;
  source: ChannelSource;
  pendingDecisionId?: string;
  createdAt: string;
  updatedAt: string;
  artifacts: {
    pmDir: string;
    devDir: string;
    qaDir: string;
  };
}

export interface LedgerEvent {
  seq: number;
  timestamp: string;
  taskId: string;
  actor: AgentRole | "human" | "harness" | "hub";
  type:
    | "task_created"
    | "state_transition"
    | "worker_dispatched"
    | "worker_steered"
    | "worker_completed"
    | "worker_suspended"
    | "worker_aborted"
    | "worker_question_asked"
    | "worker_question_answered"
    | "worker_question_escalated"
    | "contract_gate_retry"
    | "decision_requested"
    | "decision_resolved"
    | "human_notified"
    | "leader_session_rotated"
    | "task_released";
  payload: Record<string, unknown>;
}
