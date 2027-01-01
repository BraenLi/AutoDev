import path from "node:path";
import { loadAutoDevConfig, type OutboundMessage } from "../../core/contracts/src/index.ts";
import { TaskStore } from "../../core/harness/src/index.ts";

interface PiToolContext {
  ui?: {
    notify?: (msg: string, level?: string) => void;
    select?: (title: string, options: string[]) => Promise<string | undefined>;
  };
}

interface PiToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: PiToolContext,
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
}

interface PiExtensionAPI {
  registerTool(tool: PiToolDef): void;
}

async function postToHubBridge(endpoint: string, body: unknown): Promise<Record<string, unknown> | null> {
  const baseUrl = process.env.AUTODEV_HUB_INTERNAL_URL;
  if (!baseUrl) return null;
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = process.env.AUTODEV_HUB_INTERNAL_TOKEN;
  if (token) {
    headers["x-autodev-token"] = token;
  }
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${endpoint}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Hub bridge error (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export default function humanBridgeExtension(pi: PiExtensionAPI): void {
  const repoRoot = path.resolve(process.env.AUTODEV_REPO_ROOT ?? process.cwd());
  const config = loadAutoDevConfig(repoRoot);
  const store = new TaskStore(repoRoot, config.runtimeDir);

  pi.registerTool({
    name: "notify_human",
    label: "Notify Human",
    description:
      "Send a non-blocking progress update or final delivery summary to the human via CLI and Feishu (if connected).",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Associated task ID" },
        kind: {
          type: "string",
          enum: ["progress_update", "delivery_summary", "error"],
          description: "Notification category",
        },
        title: { type: "string", description: "Short headline" },
        body: { type: "string", description: "Markdown summary body" },
      },
      required: ["taskId", "kind", "title", "body"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const taskId = String(params.taskId);
      const manifest = store.getTask(taskId);
      const message: OutboundMessage = {
        kind: params.kind as OutboundMessage["kind"],
        taskId,
        targetChannel: manifest.source.channel,
        chatId: manifest.source.chatId,
        threadId: manifest.source.threadId,
        title: String(params.title),
        body: String(params.body),
      };

      store.appendLedger(taskId, "leader", "human_notified", {
        kind: message.kind,
        title: message.title,
      });

      const hubRes = await postToHubBridge("/internal/notify", message);
      if (!hubRes && ctx?.ui?.notify) {
        ctx.ui.notify(`[${taskId}] ${message.title}`, "info");
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ delivered: true, viaHub: Boolean(hubRes), message }, null, 2),
          },
        ],
      };
    },
  });

  pi.registerTool({
    name: "request_human_decision",
    label: "Request Human Decision",
    description:
      "Send an interactive decision request to the human via Feishu card + CLI. Defaults to non-blocking async mode under LeaderHub so Leader stays responsive to other tasks until the human replies via button or free-text thread message.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Associated task ID" },
        question: { type: "string", description: "Clear question with background and recommended option" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "2-4 actionable options for the human to pick from",
        },
        contextRefs: {
          type: "array",
          items: { type: "string" },
          description: "Optional artifact paths providing supporting context",
        },
        parentQuestionId: {
          type: "string",
          description: "Optional worker question ID (Q-xxx) if escalating from a worker",
        },
        blocking: {
          type: "boolean",
          description: "If false (default under Hub), returns immediately and wakes Leader when human replies",
        },
      },
      required: ["taskId", "question", "options"],
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const taskId = String(params.taskId);
      const question = String(params.question);
      const options = Array.isArray(params.options) ? params.options.map(String) : ["Approve", "Reject"];
      const contextRefs = Array.isArray(params.contextRefs) ? params.contextRefs.map(String) : [];
      const parentQuestionId = params.parentQuestionId ? String(params.parentQuestionId) : undefined;
      const blocking = params.blocking === true;

      const manifest = store.getTask(taskId);
      const record = store.createDecision(taskId, question, options, contextRefs, parentQuestionId);

      const outbound: OutboundMessage = {
        kind: "decision_request",
        taskId,
        targetChannel: manifest.source.channel,
        chatId: manifest.source.chatId,
        threadId: manifest.source.threadId,
        title: `需要人工决策: ${manifest.title}`,
        body: `${question}\n\n*(可点击按钮确认，或直接在本话题回复自由文本)*`,
        decisionId: record.id,
        options: options.map((opt, idx) => ({
          label: opt,
          value: opt,
          style: idx === 0 ? "primary" : "default",
        })),
        metadata: { contextRefs, parentQuestionId },
      };

      const endpoint = blocking ? "/internal/decision" : "/internal/decision-async";
      const hubRes = await postToHubBridge(endpoint, { decision: record, outbound });
      if (hubRes) {
        return {
          content: [{ type: "text", text: JSON.stringify(hubRes, null, 2) }],
          details: hubRes,
        };
      }

      if (ctx?.ui?.select) {
        const picked = await ctx.ui.select(`[${taskId}] ${question}`, options);
        if (picked) {
          const resolved = store.resolveDecision(taskId, record.id, picked, "cli-user", "cli");
          return {
            content: [{ type: "text", text: JSON.stringify(resolved, null, 2) }],
            details: resolved,
          };
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "awaiting_human",
                decisionId: record.id,
                message:
                  "Decision recorded as pending. Present the question and options directly to the human and yield until they reply.",
                record,
              },
              null,
              2,
            ),
          },
        ],
        details: record,
      };
    },
  });
}
