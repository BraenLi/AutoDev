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
  eventId?: string;
  ignored?: string;
  inbound?: InboundMessage;
  unauthorized?: string;
}

export interface FeishuCardActionParseResult {
  challenge?: string;
  eventId?: string;
  resolution?: DecisionResolution;
  updatedCard?: Record<string, unknown>;
  responseBody?: Record<string, unknown>;
  unauthorized?: string;
  ignored?: string;
}

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const EVENT_DEDUPE_TTL_MS = 10 * 60 * 1000;
const EVENT_DEDUPE_MAX_ENTRIES = 5_000;

export function decryptFeishuPayload(
  encryptedBase64: string,
  encryptKey: string,
): Record<string, unknown> {
  const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
  const buf = Buffer.from(encryptedBase64, "base64");
  if (buf.length <= 16) {
    throw new Error("Encrypted Feishu payload is too short");
  }
  const iv = buf.subarray(0, 16);
  const ciphertext = buf.subarray(16);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(decrypted) as Record<string, unknown>;
}

export function verifyFeishuSignature(
  headers: http.IncomingHttpHeaders,
  rawBody: string,
  encryptKey: string,
): boolean {
  const timestamp = String(headers["x-lark-request-timestamp"] ?? "");
  const nonce = String(headers["x-lark-request-nonce"] ?? "");
  const signature = String(headers["x-lark-signature"] ?? "");
  if (!timestamp || !nonce || !signature) return false;

  const expected = crypto
    .createHash("sha256")
    .update(timestamp + nonce + encryptKey + rawBody, "utf8")
    .digest("hex");

  const sigBuf = Buffer.from(signature, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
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
  config: Pick<FeishuChannelConfig, "verificationToken" | "allowedChatIds" | "allowedOpenIds"> & {
    encryptKey?: string;
  },
): FeishuEventParseResult {
  if (!config.verificationToken && !config.encryptKey) {
    return { unauthorized: "Feishu verificationToken or encryptKey must be configured" };
  }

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

  const eventId = header.event_id ? String(header.event_id) : undefined;
  const eventType = String(header.event_type ?? "");
  if (eventType !== "im.message.receive_v1") {
    return { eventId, ignored: `Unsupported event_type: ${eventType}` };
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
    return { eventId, unauthorized: `Chat ${chatId} is not in allowedChatIds` };
  }
  if (config.allowedOpenIds.length > 0 && !config.allowedOpenIds.includes(senderOpenId)) {
    return { eventId, unauthorized: `User ${senderOpenId} is not in allowedOpenIds` };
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
    return { eventId, ignored: "Empty message text after stripping mentions" };
  }

  return {
    eventId,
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
  config: Pick<FeishuChannelConfig, "verificationToken" | "allowedOpenIds"> & {
    encryptKey?: string;
  },
): FeishuCardActionParseResult {
  if (!config.verificationToken && !config.encryptKey) {
    return { unauthorized: "Feishu verificationToken or encryptKey must be configured" };
  }

  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    if (config.verificationToken && payload.token !== config.verificationToken) {
      return { unauthorized: "Invalid Feishu card url_verification token" };
    }
    return { challenge: payload.challenge };
  }

  const isV2 = payload.schema === "2.0" || Boolean(payload.header && payload.event);
  const header = (payload.header ?? {}) as Record<string, unknown>;
  const event = (payload.event ?? {}) as Record<string, unknown>;
  const eventId = header.event_id ? String(header.event_id) : undefined;

  const token = String(isV2 ? header.token ?? payload.token ?? "" : payload.token ?? "");
  if (config.verificationToken && token !== config.verificationToken) {
    return { eventId, unauthorized: "Invalid Feishu card callback token" };
  }

  const openId = isV2
    ? String((event.operator as Record<string, unknown>)?.open_id ?? "unknown")
    : String(payload.open_id ?? (payload.operator as Record<string, unknown>)?.open_id ?? "unknown");

  if (config.allowedOpenIds.length > 0 && !config.allowedOpenIds.includes(openId)) {
    return { eventId, unauthorized: `User ${openId} is not allowed to approve cards` };
  }

  const action = (isV2 ? event.action ?? {} : payload.action ?? {}) as Record<string, unknown>;
  const value = (action.value ?? {}) as Record<string, unknown>;
  if (value.action !== "resolve_decision" || !value.decisionId || !value.selectedOption) {
    return { eventId, ignored: "Not an AutoDev decision card action" };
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

  const responseBody = isV2
    ? {
        toast: { type: "success", content: `已确认：${selectedOption}` },
        card: { type: "raw", data: updatedCard },
      }
    : updatedCard;

  return { eventId, resolution, updatedCard, responseBody };
}

export class FeishuAdapter implements ChannelAdapter {
  readonly name = "feishu";
  private config: FeishuChannelConfig;
  private server: http.Server | null = null;
  private callbacks: ChannelCallbacks | null = null;
  private tenantToken = "";
  private tenantTokenExpiresAt = 0;
  private seenEventIds = new Map<string, number>();

  constructor(config: FeishuChannelConfig) {
    this.config = config;
  }

  getListeningPort(): number | null {
    const addr = this.server?.address();
    return typeof addr === "object" && addr ? addr.port : null;
  }

  private isDuplicateEvent(eventId?: string): boolean {
    if (!eventId) return false;
    const now = Date.now();
    // Prune expired entries when cache grows
    if (this.seenEventIds.size >= EVENT_DEDUPE_MAX_ENTRIES) {
      for (const [id, ts] of this.seenEventIds.entries()) {
        if (now - ts > EVENT_DEDUPE_TTL_MS) {
          this.seenEventIds.delete(id);
        }
      }
      while (this.seenEventIds.size >= EVENT_DEDUPE_MAX_ENTRIES) {
        const oldest = this.seenEventIds.keys().next().value;
        if (!oldest) break;
        this.seenEventIds.delete(oldest);
      }
    }

    const prev = this.seenEventIds.get(eventId);
    if (prev !== undefined && now - prev <= EVENT_DEDUPE_TTL_MS) {
      return true;
    }
    this.seenEventIds.set(eventId, now);
    return false;
  }

  async start(callbacks: ChannelCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    const bindHost = this.config.bindHost ?? "0.0.0.0";
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.config.webhookPort, bindHost, () => resolve());
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405).end("Method Not Allowed");
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_WEBHOOK_BODY_BYTES) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Payload Too Large" }));
        return;
      }
      chunks.push(buf);
    }

    const rawBody = Buffer.concat(chunks).toString("utf8");
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody || "{}") as Record<string, unknown>;
    } catch {
      res.writeHead(400).end("Invalid JSON");
      return;
    }

    // If encryptKey is configured, verify signature when present and decrypt encrypted payloads
    if (this.config.encryptKey) {
      const hasSigHeaders = Boolean(
        req.headers["x-lark-signature"] ||
          req.headers["x-lark-request-timestamp"] ||
          req.headers["x-lark-request-nonce"],
      );
      if (hasSigHeaders && !verifyFeishuSignature(req.headers, rawBody, this.config.encryptKey)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Feishu request signature" }));
        return;
      }
      if (typeof payload.encrypt === "string") {
        try {
          payload = decryptFeishuPayload(payload.encrypt, this.config.encryptKey);
        } catch (err) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `Failed to decrypt Feishu payload: ${(err as Error).message}` }));
          return;
        }
      }
    }

    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;

    if (pathname === this.config.webhookPath) {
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
      if (parsed.eventId && this.isDuplicateEvent(parsed.eventId)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, duplicate: true }));
        return;
      }
      if (parsed.inbound && this.callbacks) {
        void this.callbacks.onInbound(parsed.inbound);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === this.config.cardCallbackPath) {
      const parsed = parseFeishuCardAction(payload, this.config);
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
      if (parsed.eventId && this.isDuplicateEvent(parsed.eventId)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, duplicate: true }));
        return;
      }
      if (parsed.resolution && this.callbacks) {
        await this.callbacks.onDecisionResolution(parsed.resolution);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(parsed.responseBody ?? parsed.updatedCard ?? { ok: true }));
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
