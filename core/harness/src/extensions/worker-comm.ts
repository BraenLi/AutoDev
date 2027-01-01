import path from "node:path";
import {
  loadAutoDevConfig,
  type WorkerQuestionCategory,
  type WorkerRole,
} from "../../../contracts/src/index.ts";
import { TaskStore, writeFileAtomic } from "../state-machine.ts";

export interface AskLeaderInput {
  question: string;
  category: WorkerQuestionCategory;
  blocking: boolean;
  options?: string[];
  recommended?: string;
  contextRefs?: string[];
}

export interface AskLeaderResponse {
  status: "answered" | "suspended_for_human" | "noted_non_blocking" | "limit_exceeded";
  questionId?: string;
  answer?: string;
  answeredBy?: "leader" | "human";
  decisionId?: string;
  instruction?: string;
  proceedWith?: string;
}

export interface WorkerCommEnv {
  repoRoot: string;
  taskId: string;
  runId: string;
  role: WorkerRole;
  sessionDir?: string;
  hubInternalUrl?: string;
  hubInternalToken?: string;
  maxQuestionsPerRun: number;
  fastPathTimeoutMs: number;
}

export function writeSuspensionMarker(
  store: TaskStore,
  taskId: string,
  runId: string,
  payload: { questionId: string; decisionId?: string; reason: string; sessionDir?: string },
): string {
  const markerPath = path.join(store.getWorkOrdersDir(taskId), `${runId}.suspended.json`);
  writeFileAtomic(
    markerPath,
    JSON.stringify({ ...payload, suspendedAt: new Date().toISOString() }, null, 2) + "\n",
  );
  return markerPath;
}

export async function submitWorkerQuestion(
  env: WorkerCommEnv,
  input: AskLeaderInput,
  currentCount: number,
  hubTransport?: (endpoint: string, body: unknown) => Promise<Record<string, unknown>>,
): Promise<AskLeaderResponse> {
  if (currentCount >= env.maxQuestionsPerRun) {
    return {
      status: "limit_exceeded",
      instruction: `Reached maxQuestionsPerRun (${env.maxQuestionsPerRun}). Proceed with your best documented assumption or finish with open-questions.`,
    };
  }

  const config = loadAutoDevConfig(env.repoRoot);
  const store = new TaskStore(env.repoRoot, config.runtimeDir);
  const record = store.createWorkerQuestion({
    taskId: env.taskId,
    runId: env.runId,
    role: env.role,
    question: input.question,
    category: input.category,
    blocking: input.blocking,
    options: input.options,
    recommended: input.recommended,
    contextRefs: input.contextRefs,
    resumeSessionDir: env.sessionDir,
  });

  const postToHub =
    hubTransport ??
    (env.hubInternalUrl
      ? async (endpoint: string, body: unknown) => {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (env.hubInternalToken) {
            headers["x-autodev-token"] = env.hubInternalToken;
          }
          const res = await fetch(`${env.hubInternalUrl!.replace(/\/+$/, "")}${endpoint}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            throw new Error(`Hub question bridge error (${res.status}): ${await res.text()}`);
          }
          return (await res.json()) as Record<string, unknown>;
        }
      : null);

  if (!input.blocking) {
    if (postToHub) {
      await postToHub("/internal/worker-question", {
        question: record,
        fastPathTimeoutMs: 0,
      }).catch(() => {});
    }
    return {
      status: "noted_non_blocking",
      questionId: record.id,
      proceedWith: input.recommended ?? "your documented default assumption",
      instruction: "Question logged for Leader visibility. Continue execution without blocking.",
    };
  }

  if (postToHub) {
    try {
      const reply = await postToHub("/internal/worker-question", {
        question: record,
        fastPathTimeoutMs: env.fastPathTimeoutMs,
      });

      if (reply.status === "answered" && typeof reply.answer === "string") {
        return {
          status: "answered",
          questionId: record.id,
          answer: reply.answer,
          answeredBy: (reply.answeredBy as "leader" | "human") ?? "leader",
        };
      }

      writeSuspensionMarker(store, env.taskId, env.runId, {
        questionId: record.id,
        decisionId: typeof reply.decisionId === "string" ? reply.decisionId : undefined,
        reason: String(reply.reason ?? "Escalated for human decision"),
        sessionDir: env.sessionDir,
      });

      return {
        status: "suspended_for_human",
        questionId: record.id,
        decisionId: typeof reply.decisionId === "string" ? reply.decisionId : undefined,
        instruction:
          "This question requires human decision (or timed out on fast path). Save any intermediate notes/progress and finish this turn cleanly without error; you will be resumed automatically with the answer.",
      };
    } catch {
      // Fallback to durable suspend if Hub is unreachable
    }
  }

  writeSuspensionMarker(store, env.taskId, env.runId, {
    questionId: record.id,
    reason: "No live LeaderHub fast-path channel; suspended for Leader/human reply",
    sessionDir: env.sessionDir,
  });

  return {
    status: "suspended_for_human",
    questionId: record.id,
    instruction:
      "Question recorded in task store. Save intermediate progress and end this turn cleanly so Leader can answer or escalate and resume your session.",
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
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
}

interface PiExtensionAPI {
  registerTool(tool: PiToolDef): void;
}

export default function workerCommExtension(pi: PiExtensionAPI): void {
  const repoRoot = process.env.AUTODEV_REPO_ROOT;
  const taskId = process.env.AUTODEV_TASK_ID;
  const runId = process.env.AUTODEV_RUN_ID;
  const role = process.env.AUTODEV_ROLE as WorkerRole | undefined;

  if (!repoRoot || !taskId || !runId || !role) return;

  const config = loadAutoDevConfig(repoRoot);
  const env: WorkerCommEnv = {
    repoRoot,
    taskId,
    runId,
    role,
    sessionDir: process.env.AUTODEV_SESSION_DIR,
    hubInternalUrl: process.env.AUTODEV_HUB_INTERNAL_URL,
    hubInternalToken: process.env.AUTODEV_HUB_INTERNAL_TOKEN,
    maxQuestionsPerRun: Number(
      process.env.AUTODEV_MAX_QUESTIONS_PER_RUN ?? config.workerComm.maxQuestionsPerRun,
    ),
    fastPathTimeoutMs:
      Number(process.env.AUTODEV_FAST_PATH_TIMEOUT_SEC ?? config.workerComm.fastPathTimeoutSec) *
      1000,
  };

  let questionCount = 0;

  pi.registerTool({
    name: "ask_leader",
    label: "Ask Leader for Clarification or Decision",
    description:
      "Ask the Leader Agent a structured question during execution. Technical questions are answered via fast-path in-place; business ambiguities escalated to a human suspend cleanly so you can be resumed with the answer.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Clear, concise question needing resolution" },
        category: {
          type: "string",
          enum: ["business_ambiguity", "technical_tradeoff", "scope_change", "blocked_env"],
          description: "Question category",
        },
        blocking: {
          type: "boolean",
          description: "True if you cannot safely proceed without an answer; false for FYI/non-blocking note",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description: "2-4 concrete options",
        },
        recommended: { type: "string", description: "Your recommended default option" },
        contextRefs: {
          type: "array",
          items: { type: "string" },
          description: "Relevant file paths for context",
        },
      },
      required: ["question", "category", "blocking"],
    },
    async execute(_id, params) {
      const response = await submitWorkerQuestion(
        env,
        {
          question: String(params.question),
          category: params.category as WorkerQuestionCategory,
          blocking: Boolean(params.blocking),
          options: Array.isArray(params.options) ? params.options.map(String) : [],
          recommended: params.recommended ? String(params.recommended) : undefined,
          contextRefs: Array.isArray(params.contextRefs) ? params.contextRefs.map(String) : [],
        },
        questionCount,
      );
      if (response.status !== "limit_exceeded") {
        questionCount += 1;
      }
      return {
        content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        details: response,
      };
    },
  });
}
