export type ChannelType = "cli" | "feishu";

export interface InboundMessage {
  id: string;
  channel: ChannelType;
  chatId?: string;
  threadId?: string;
  senderId: string;
  text: string;
  mode?: "auto" | "prompt" | "steer" | "follow_up";
  taskId?: string;
  timestamp: string;
}

export interface DecisionOption {
  label: string;
  value: string;
  style?: "primary" | "default" | "danger";
}

export interface OutboundMessage {
  kind: "progress_update" | "decision_request" | "delivery_summary" | "error";
  taskId?: string;
  targetChannel?: ChannelType;
  chatId?: string;
  threadId?: string;
  title: string;
  body: string;
  decisionId?: string;
  options?: DecisionOption[];
  metadata?: Record<string, unknown>;
}

export interface DecisionResolution {
  decisionId: string;
  selectedOption: string;
  comment?: string;
  resolvedBy: string;
  channel: ChannelType;
}

export type HubClientCommand =
  | { id?: string; type: "send_message"; message: InboundMessage }
  | { id?: string; type: "resolve_decision"; resolution: DecisionResolution }
  | { id?: string; type: "abort_leader" }
  | { id?: string; type: "get_status" }
  | { id?: string; type: "list_decisions" }
  | { id?: string; type: "list_workers" }
  | { id?: string; type: "list_questions" }
  | { id?: string; type: "rotate_leader_session"; reason?: string };

export type HubServerEvent =
  | { id?: string; type: "ack"; ok: boolean; data?: unknown; error?: string }
  | { type: "leader_event"; event: Record<string, unknown> }
  | { type: "outbound"; message: OutboundMessage }
  | { type: "decision_resolved"; resolution: DecisionResolution }
  | { type: "worker_finished"; result: Record<string, unknown> }
  | { type: "worker_question"; question: Record<string, unknown> }
  | { type: "hub_notice"; level: "info" | "warn" | "error"; message: string };
