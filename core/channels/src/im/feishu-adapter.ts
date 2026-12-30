import crypto from "node:crypto";
import http from "node:http";
import type {
  DecisionResolution,
  FeishuChannelConfig,
  InboundMessage,
  OutboundMessage,
} from "../../../contracts/src/index.ts";
import type { ChannelAdapter, ChannelCallbacks } from "./channel-adapter.ts";

export interface FeishuEventParseResult {
  challenge?: string;
  ignored?: string;
  inbound?: InboundMessage;
  unauthorized?: string;
}

export interface FeishuCardActionParseResult {
  resolution?: DecisionResolution;
  updatedCard?: Record<string, unknown>;
  unauthorized?: string;
  ignored?: string;
}

export function buildFeishuInteractiveCard(msg: OutboundMessage): Record<string, unknown> {
  const headerTemplate =
    msg.kind === "delivery_summary"
      ? "green"
      : msg.kind === "decision_request"
        ? "orange"
        : msg.kind === "error"
          ? "red"
          : "blue";

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: msg.body,
    },
  ];

  if (msg.taskId) {
    elements.unshift({
      tag: "note",
      elements: [{ tag: "plain_text", content: `Task: ${msg.taskId}` }],
    });
  }

  if (msg.kind === "decision_request" && msg.decisionId && msg.options && msg.options.length > 0) {
    elements.push({
      tag: "action",
      actions: msg.options.map((opt) => ({
        tag: "button",
        text: { tag: "plain_text", content: opt.label },
        type: opt.style === "primary" ? "primary" : opt.style === "danger" ? "danger" : "default",
        value: {
          action: "resolve_decision",
          decisionId: msg.decisionId,
          taskId: msg.taskId ?? "",
          selectedOption: opt.value,
        },
      })),
    });
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: { tag: "plain_text", content: msg.title },
    },
    elements,
  };
}

export function parseFeishuWebhookEvent(
  payload: Record<string, unknown>,
  config: Pick<FeishuChannelConfig, "verificationToken" | "allowedChatIds" | "allowedOpenIds">,
): FeishuEventParseResult {
  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    if (config.verificationToken && payload.token !== config.verificationToken) {
      return { unauthorized: "Invalid Feishu verification token" };
    }
    return { challenge: payload.challenge };
  }

  const header = (payload.header ?? {}) as Record<string, unknown>;
  const token = String(header.token ?? payload.token ?? "");
  if (config.verificationToken && token !== config.verificationToken) {
    return { unauthorized: "Invalid Feishu event token" };
  }

  const eventType = String(header.event_type ?? "");
  if (eventType !== "im.message.receive_v1") {
    return { ignored: `Unsupported event_type: ${eventType}` };
  }

  const event = (payload.event ?? {}) as Record<string, unknown>;
  const sender = ((event.sender as Record<string, unknown>)?.sender_id ?? {}) as Record<
    string,
    unknown
  >;
  const senderOpenId = String(sender.open_id ?? "unknown");
  const message = (event.message ?? {}) as Record<string, unknown>;
  const chatId = String(message.chat_id ?? "");
  const messageId = String(message.message_id ?? crypto.randomUUID());
  const threadId = String(message.root_id || message.thread_id || messageId);

  if (config.allowedChatIds.length > 0 && !config.allowedChatIds.includes(chatId)) {
    return { unauthorized: `Chat ${chatId} is not in allowedChatIds` };
  }
  if (config.allowedOpenIds.length > 0 && !config.allowedOpenIds.includes(senderOpenId)) {
    return { unauthorized: `User ${senderOpenId} is not in allowedOpenIds` };
  }

  let text = "";
  const rawContent = String(message.content ?? "{}");
  try {
    const parsedContent = JSON.parse(rawContent) as { text?: string };
    text = String(parsedContent.text ?? "");
  } catch {
    text = rawContent;
  }

  // Strip Feishu @_user_N mention placeholders
  text = text.replace(/@_user_\d+\s*/g, "").trim();
  if (!text) {
    return { ignored: "Empty message text after stripping mentions" };
  }

  return {
    inbound: {
      id: messageId,
      channel: "feishu",
      chatId,
      threadId,
      senderId: senderOpenId,
      text,
      mode: "auto",
      timestamp: new Date().toISOString(),
    },
  };
}

export function parseFeishuCardAction(
  payload: Record<string, unknown>,
  config: Pick<FeishuChannelConfig, "verificationToken" | "allowedOpenIds">,
): FeishuCardActionParseResult {
  const token = String(payload.token ?? "");
  if (config.verificationToken && token !== config.verificationToken) {
    return { unauthorized: "Invalid Feishu card callback token" };
  }

  const openId = String(payload.open_id ?? (payload.operator as Record<string, unknown>)?.open_id ?? "unknown");
  if (config.allowedOpenIds.length > 0 && !config.allowedOpenIds.includes(openId)) {
    return { unauthorized: `User ${openId} is not allowed to approve cards` };
  }

  const action = (payload.action ?? {}) as Record<string, unknown>;
  const value = (action.value ?? {}) as Record<string, unknown>;
  if (value.action !== "resolve_decision" || !value.decisionId || !value.selectedOption) {
    return { ignored: "Not an AutoDev decision card action" };
  }

  const decisionId = String(value.decisionId);
  const taskId = String(value.taskId ?? "");
  const selectedOption = String(value.selectedOption);

  const resolution: DecisionResolution = {
    decisionId,
    selectedOption,
    resolvedBy: openId,
    channel: "feishu",
  };

  const updatedCard = {
    config: { wide_screen_mode: true },
    header: {
      template: "green",
      title: { tag: "plain_text", content: `决策已确认 (${taskId || decisionId})` },
    },
    elements: [
      {
        tag: "markdown",
        content: `已选择：**${selectedOption}**\n确认人：\`${openId}\`（飞书）`,
      },
    ],
  };

  return { resolution, updatedCard };
}

export class FeishuAdapter implements ChannelAdapter {
  readonly name = "feishu";
  private config: FeishuChannelConfig;
  private server: http.Server | null = null;
  private callbacks: ChannelCallbacks | null = null;
  private tenantToken = "";
  private tenantTokenExpiresAt = 0;

  constructor(config: FeishuChannelConfig) {
    this.config = config;
  }

  async start(callbacks: ChannelCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.config.webhookPort, "0.0.0.0", () => resolve());
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405).end("Method Not Allowed");
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
    } catch {
      res.writeHead(400).end("Invalid JSON");
      return;
    }

    if (req.url === this.config.webhookPath) {
      const parsed = parseFeishuWebhookEvent(payload, this.config);
      if (parsed.unauthorized) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: parsed.unauthorized }));
        return;
      }
      if (parsed.challenge) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: parsed.challenge }));
        return;
      }
      if (parsed.inbound && this.callbacks) {
        void this.callbacks.onInbound(parsed.inbound);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === this.config.cardCallbackPath) {
      const parsed = parseFeishuCardAction(payload, this.config);
      if (parsed.unauthorized) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: parsed.unauthorized }));
        return;
      }
      if (parsed.resolution && this.callbacks) {
        await this.callbacks.onDecisionResolution(parsed.resolution);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(parsed.updatedCard ?? { ok: true }));
      return;
    }

    res.writeHead(404).end("Not Found");
  }

  private async getTenantAccessToken(): Promise<string> {
    if (this.tenantToken && Date.now() < this.tenantTokenExpiresAt - 60_000) {
      return this.tenantToken;
    }
    const url = `${this.config.apiBaseUrl.replace(/\/+$/, "")}/auth/v3/tenant_access_token/internal`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        app_id: this.config.appId,
        app_secret: this.config.appSecret,
      }),
    });
    const data = (await res.json()) as { tenant_access_token?: string; expire?: number; msg?: string };
    if (!res.ok || !data.tenant_access_token) {
      throw new Error(`Failed to fetch Feishu tenant token: ${data.msg ?? res.statusText}`);
    }
    this.tenantToken = data.tenant_access_token;
    this.tenantTokenExpiresAt = Date.now() + (data.expire ?? 7200) * 1000;
    return this.tenantToken;
  }

  async sendOutbound(message: OutboundMessage): Promise<void> {
    if (message.targetChannel && message.targetChannel !== "feishu") {
      return;
    }
    const targetChatId = message.chatId ?? this.config.allowedChatIds[0];
    if (!targetChatId) return;

    const token = await this.getTenantAccessToken();
    const card = buildFeishuInteractiveCard(message);
    const baseUrl = this.config.apiBaseUrl.replace(/\/+$/, "");

    const endpoint = message.threadId
      ? `${baseUrl}/im/v1/messages/${encodeURIComponent(message.threadId)}/reply`
      : `${baseUrl}/im/v1/messages?receive_id_type=chat_id`;

    const body = message.threadId
      ? { msg_type: "interactive", content: JSON.stringify(card), reply_in_thread: true }
      : { receive_id: targetChatId, msg_type: "interactive", content: JSON.stringify(card) };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`Feishu sendOutbound failed (${res.status}): ${await res.text()}`);
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}
