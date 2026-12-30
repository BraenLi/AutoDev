import type {
  DecisionResolution,
  InboundMessage,
  OutboundMessage,
} from "../../../contracts/src/index.ts";

export interface ChannelCallbacks {
  onInbound(message: InboundMessage): Promise<void>;
  onDecisionResolution(resolution: DecisionResolution): Promise<void>;
}

export interface ChannelAdapter {
  readonly name: string;
  start(callbacks: ChannelCallbacks): Promise<void>;
  sendOutbound(message: OutboundMessage): Promise<void>;
  onDecisionResolved?(resolution: DecisionResolution): Promise<void>;
  stop(): Promise<void>;
}
