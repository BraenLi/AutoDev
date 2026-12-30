import type { WorkerRole } from "./config.ts";

export type ProposalStatus = "pending" | "approved" | "rejected";

export interface CharterProposal {
  id: string;
  role: WorkerRole;
  title: string;
  rationale: string;
  targetSubpath: ".pi/AGENTS.md";
  sectionHeading: string;
  proposedAddition: string;
  status: ProposalStatus;
  createdAt: string;
  reviewedAt?: string;
  reviewedBy?: "leader" | "human";
  reviewReason?: string;
}

export interface CellHealth {
  role: WorkerRole;
  cellDir: string;
  charterBytes: number;
  skillCount: number;
  memoryFileCount: number;
  memoryTotalBytes: number;
  pendingProposalCount: number;
  needsPurification: boolean;
  reasons: string[];
}

export interface PurificationResult {
  role: WorkerRole;
  runId: string;
  success: boolean;
  before: CellHealth;
  after: CellHealth;
  summary: string;
  logPath: string;
}

export interface EvolutionLedgerEvent {
  seq: number;
  timestamp: string;
  role: WorkerRole;
  actor: "leader" | "human" | WorkerRole;
  type: "proposal_approved" | "proposal_rejected" | "purification_completed" | "charter_updated";
  payload: Record<string, unknown>;
}
