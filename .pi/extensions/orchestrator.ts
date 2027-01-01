import fs from "node:fs";
import path from "node:path";
import {
  loadAutoDevConfig,
  type DispatchMode,
  type ReleaseGateMode,
  type TaskState,
  type WorkerQuestionRecord,
  type WorkerRole,
} from "../../core/contracts/src/index.ts";
import {
  releaseTaskDelivery,
  TaskStore,
  WorkerManager,
  WorktreeManager,
} from "../../core/harness/src/index.ts";

interface PiToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
}

interface PiExtensionAPI {
  registerTool(tool: PiToolDef): void;
}

function getRepoRoot(): string {
  return path.resolve(process.env.AUTODEV_REPO_ROOT ?? process.cwd());
}

function createRuntime() {
  const repoRoot = getRepoRoot();
  const config = loadAutoDevConfig(repoRoot);
  const store = new TaskStore(repoRoot, config.runtimeDir);
  const worktrees = new WorktreeManager(repoRoot, config.runtimeDir);
  const workers = new WorkerManager(repoRoot, config, store, worktrees);
  return { repoRoot, config, store, worktrees, workers };
}

async function callHub(endpoint: string, body: unknown): Promise<Record<string, unknown> | null> {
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

function jsonText(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data,
  };
}

export default function orchestratorExtension(pi: PiExtensionAPI): void {
  const runtime = createRuntime();

  pi.registerTool({
    name: "task_create",
    label: "Create AutoDev Task",
    description: "Create a new R&D task in the AutoDev ledger and initialize isolated artifact/session directories.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short human-readable task title" },
        description: { type: "string", description: "Original requirement or goal description" },
        channel: { type: "string", enum: ["cli", "feishu"], description: "Originating channel (default: cli)" },
        chatId: { type: "string", description: "Optional IM chat ID" },
        threadId: { type: "string", description: "Optional IM thread/root message ID" },
        senderId: { type: "string", description: "Optional requester ID" },
      },
      required: ["title", "description"],
    },
    async execute(_id, params) {
      const manifest = runtime.store.createTask({
        title: String(params.title),
        description: String(params.description),
        baseBranch: runtime.config.baseBranch,
        maxReworkRounds: runtime.config.maxReworkRounds,
        source: {
          channel: (params.channel as "cli" | "feishu") ?? "cli",
          chatId: params.chatId ? String(params.chatId) : undefined,
          threadId: params.threadId ? String(params.threadId) : undefined,
          senderId: params.senderId ? String(params.senderId) : undefined,
        },
      });
      return jsonText(manifest);
    },
  });

  pi.registerTool({
    name: "task_transition",
    label: "Transition Task State",
    description:
      "Validate and advance a task to the next legal state (INTAKE, DISCOVERY, DEVELOPMENT, ACCEPTANCE, REWORK, AWAITING_DECISION, READY_TO_RELEASE, COMPLETED, CANCELLED).",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        toState: {
          type: "string",
          enum: [
            "INTAKE",
            "DISCOVERY",
            "DEVELOPMENT",
            "ACCEPTANCE",
            "REWORK",
            "AWAITING_DECISION",
            "READY_TO_RELEASE",
            "COMPLETED",
            "CANCELLED",
          ],
          description: "Target task state",
        },
        reason: { type: "string", description: "Why the Leader is making this transition" },
      },
      required: ["taskId", "toState", "reason"],
    },
    async execute(_id, params) {
      const taskId = String(params.taskId);
      const toState = params.toState as TaskState;
      const manifest = runtime.store.transitionTask(
        taskId,
        toState,
        String(params.reason),
        "leader",
      );
      if (toState === "CANCELLED") {
        const cleaned = await callHub("/internal/task/cleanup-worktrees", { taskId });
        if (!cleaned) {
          runtime.worktrees.cleanupTaskWorktrees(taskId);
        }
      }
      return jsonText(manifest);
    },
  });

  pi.registerTool({
    name: "get_task_snapshot",
    label: "Get Task Snapshot",
    description: "Inspect a task manifest, remaining rework budget, available artifact filenames, pending questions, and recent ledger events.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
      },
      required: ["taskId"],
    },
    async execute(_id, params) {
      return jsonText(runtime.store.getTaskSnapshot(String(params.taskId)));
    },
  });

  pi.registerTool({
    name: "list_tasks",
    label: "List AutoDev Tasks",
    description: "List all tasks tracked by AutoDev along with active background workers.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute() {
      const tasks = runtime.store.listTasks().map((t) => ({
        taskId: t.taskId,
        title: t.title,
        state: t.state,
        reworkRound: t.reworkRound,
        latestCommitSha: t.latestCommitSha,
        updatedAt: t.updatedAt,
      }));
      const hubWorkers = await callHub("/internal/worker/inspect", {});
      return jsonText({
        tasks,
        activeWorkers: hubWorkers ? hubWorkers.workers : runtime.workers.listActiveWorkers(),
      });
    },
  });

  pi.registerTool({
    name: "dispatch_worker",
    label: "Dispatch R&D Pi Worker",
    description:
      "Spawn an isolated Pi CLI worker from its root cell (PM/, Dev/, QA/). Defaults to non-blocking async mode under LeaderHub (returns runId immediately and wakes Leader upon completion).",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        role: { type: "string", enum: ["pm", "dev", "qa"], description: "Worker role to invoke" },
        objective: { type: "string", description: "Concise objective for this run" },
        instructions: { type: "string", description: "Detailed instructions and constraints" },
        mode: {
          type: "string",
          enum: ["async", "sync"],
          description: "async returns runId immediately and wakes Leader when finished; sync waits inline",
        },
        inputArtifactPaths: {
          type: "array",
          items: { type: "string" },
          description: "Paths to upstream artifact files the worker should read",
        },
        commitSha: {
          type: "string",
          description: "For QA runs: exact git commit SHA delivered by Dev",
        },
        sessionMode: {
          type: "string",
          enum: ["new", "resume"],
          description: "Whether to start a fresh session or resume persistent task session",
        },
        resumeSessionDir: {
          type: "string",
          description: "Exact session directory to resume after a worker was suspended_for_human",
        },
        injectedAnswer: {
          type: "string",
          description: "Human or Leader answer injected when resuming a suspended worker",
        },
      },
      required: ["taskId", "role", "objective", "instructions"],
    },
    async execute(_id, params) {
      const payload = {
        taskId: String(params.taskId),
        role: params.role as WorkerRole,
        objective: String(params.objective),
        instructions: String(params.instructions),
        mode: params.mode as DispatchMode | undefined,
        inputArtifactPaths: Array.isArray(params.inputArtifactPaths)
          ? params.inputArtifactPaths.map(String)
          : undefined,
        commitSha: params.commitSha ? String(params.commitSha) : undefined,
        sessionMode: params.sessionMode as "new" | "resume" | undefined,
        resumeSessionDir: params.resumeSessionDir ? String(params.resumeSessionDir) : undefined,
        injectedAnswer: params.injectedAnswer ? String(params.injectedAnswer) : undefined,
      };

      const hubReply = await callHub("/internal/worker/dispatch", {
        ...payload,
        mode: payload.mode ?? "async",
      });
      if (hubReply) return jsonText(hubReply);

      if (payload.mode === "async") {
        const ack = runtime.workers.dispatchAsync(payload);
        return jsonText({
          ...ack,
          note: "Running in solo mode without LeaderHub: Leader will not be auto-woken on completion; call inspect_worker(runId) to check status or prefer mode='sync'.",
        });
      }
      return jsonText(await runtime.workers.dispatch(payload));
    },
  });

  pi.registerTool({
    name: "inspect_worker",
    label: "Inspect Live Worker Progress",
    description:
      "Check real-time progress (turns, toolCalls, elapsedMs, lastToolName, preview) of a running or recently finished background worker.",
    parameters: {
      type: "object",
      properties: {
        runId: {
          type: "string",
          description: "Optional worker run ID; omit to list all currently running workers",
        },
      },
    },
    async execute(_id, params) {
      const runId = params.runId ? String(params.runId) : undefined;
      const hubReply = await callHub("/internal/worker/inspect", { runId });
      if (hubReply) return jsonText(hubReply);
      return jsonText(
        runId
          ? { ok: true, snapshot: runtime.workers.inspectWorker(runId) }
          : { ok: true, workers: runtime.workers.listActiveWorkers() },
      );
    },
  });

  pi.registerTool({
    name: "steer_worker",
    label: "Steer Running Worker",
    description: "Send a real-time RPC steer instruction to a currently running background worker.",
    parameters: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Active worker run ID" },
        instruction: { type: "string", description: "Steering instruction to inject immediately" },
      },
      required: ["runId", "instruction"],
    },
    async execute(_id, params) {
      const runId = String(params.runId);
      const instruction = String(params.instruction);
      const hubReply = await callHub("/internal/worker/steer", { runId, instruction });
      if (hubReply) return jsonText(hubReply);
      return jsonText(await runtime.workers.steerWorker(runId, instruction));
    },
  });

  pi.registerTool({
    name: "abort_worker",
    label: "Abort Running Worker",
    description: "Abort a running worker process immediately.",
    parameters: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Active worker run ID" },
        reason: { type: "string", description: "Reason for aborting the worker" },
      },
      required: ["runId", "reason"],
    },
    async execute(_id, params) {
      const runId = String(params.runId);
      const reason = String(params.reason);
      const hubReply = await callHub("/internal/worker/abort", { runId, reason });
      if (hubReply) return jsonText(hubReply);
      return jsonText(await runtime.workers.abortWorker(runId, reason));
    },
  });

  pi.registerTool({
    name: "list_worker_questions",
    label: "List Worker Questions",
    description: "List questions asked by PM, Dev, or QA workers via ask_leader.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Optional task ID filter" },
        status: {
          type: "string",
          enum: ["pending", "answered", "escalated", "resolved"],
          description: "Optional status filter",
        },
      },
    },
    async execute(_id, params) {
      const taskId = params.taskId ? String(params.taskId) : undefined;
      const status = params.status as WorkerQuestionRecord["status"] | undefined;
      const hubReply = await callHub("/internal/question/list", { taskId, status });
      if (hubReply) return jsonText(hubReply);
      return jsonText({ ok: true, questions: runtime.store.listWorkerQuestions(taskId, status) });
    },
  });

  pi.registerTool({
    name: "answer_worker_question",
    label: "Answer Worker Question (Fast Path)",
    description:
      "Answer a worker's technical/normative question directly. If the worker is still waiting on the fast-path, it receives your answer immediately in-place.",
    parameters: {
      type: "object",
      properties: {
        questionId: { type: "string", description: "Question ID (e.g. Q-xxxxxx)" },
        answer: { type: "string", description: "Clear authoritative answer for the worker" },
      },
      required: ["questionId", "answer"],
    },
    async execute(_id, params) {
      const questionId = String(params.questionId);
      const answer = String(params.answer);
      const hubReply = await callHub("/internal/question/answer", { questionId, answer });
      if (hubReply) return jsonText(hubReply);

      const found = runtime.store.findWorkerQuestionById(questionId);
      if (!found) return jsonText({ ok: false, error: `Question not found: ${questionId}` });
      const updated = runtime.store.updateWorkerQuestion(found.taskId, found.id, (q) => {
        q.status = "answered";
        q.answer = answer;
        q.answeredBy = "leader";
        q.answeredAt = new Date().toISOString();
      });
      return jsonText({ ok: true, record: updated, deliveredViaFastPath: false });
    },
  });

  pi.registerTool({
    name: "escalate_question_to_human",
    label: "Escalate Worker Question to Human",
    description:
      "Escalate a worker's blocking business question to the human via Feishu interactive card + CLI, and cleanly suspend the waiting worker so its session is preserved until the human replies.",
    parameters: {
      type: "object",
      properties: {
        questionId: { type: "string", description: "Worker question ID (e.g. Q-xxxxxx)" },
        questionOverride: {
          type: "string",
          description: "Optional clearer phrasing of the question for the human",
        },
        optionsOverride: {
          type: "array",
          items: { type: "string" },
          description: "Optional refined button options for the human",
        },
      },
      required: ["questionId"],
    },
    async execute(_id, params) {
      const questionId = String(params.questionId);
      const hubReply = await callHub("/internal/question/escalate", {
        questionId,
        questionOverride: params.questionOverride ? String(params.questionOverride) : undefined,
        optionsOverride: Array.isArray(params.optionsOverride)
          ? params.optionsOverride.map(String)
          : undefined,
      });
      if (hubReply) return jsonText(hubReply);

      const found = runtime.store.findWorkerQuestionById(questionId);
      if (!found) return jsonText({ ok: false, error: `Question not found: ${questionId}` });
      const decision = runtime.store.createDecision(
        found.taskId,
        params.questionOverride ? String(params.questionOverride) : found.question,
        Array.isArray(params.optionsOverride) ? params.optionsOverride.map(String) : found.options,
        found.contextRefs,
        found.id,
      );
      runtime.store.updateWorkerQuestion(found.taskId, found.id, (q) => {
        q.status = "escalated";
        q.escalatedDecisionId = decision.id;
      });
      return jsonText({ ok: true, decision, suspendedLiveWorker: false });
    },
  });

  pi.registerTool({
    name: "release_delivery",
    label: "Release Verified Delivery",
    description:
      "Execute the final release step for a READY_TO_RELEASE task: merges the verified autodev/<TASK_ID> commit into baseBranch (or keeps branch in pr_only mode), cleans up temporary task worktrees, and transitions the task to COMPLETED.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID in READY_TO_RELEASE state" },
        confirmedByHuman: {
          type: "boolean",
          description: "Set true once human has approved release when releaseGate is human_approval",
        },
        cleanupWorktrees: {
          type: "boolean",
          description: "Remove temporary Dev/QA git worktrees after release (default: true)",
        },
        releaseGateOverride: {
          type: "string",
          enum: ["human_approval", "pr_only", "auto_merge"],
          description: "Optional override of configured releaseGate policy",
        },
      },
      required: ["taskId"],
    },
    async execute(_id, params) {
      const payload = {
        taskId: String(params.taskId),
        confirmedByHuman: params.confirmedByHuman === true,
        cleanupWorktrees: params.cleanupWorktrees !== false,
        releaseGateOverride: params.releaseGateOverride as ReleaseGateMode | undefined,
      };
      const hubReply = await callHub("/internal/task/release", payload);
      if (hubReply) return jsonText(hubReply);
      return jsonText(
        releaseTaskDelivery(runtime.store, runtime.worktrees, runtime.config, payload),
      );
    },
  });

  pi.registerTool({
    name: "read_artifact",
    label: "Read Task Artifact",
    description: "Read a structured artifact produced by PM, Dev, or QA for a given task.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        role: { type: "string", enum: ["pm", "dev", "qa"], description: "Artifact owner role" },
        filename: { type: "string", description: "Artifact filename (e.g. PRD.md, acceptance-report.json)" },
      },
      required: ["taskId", "role", "filename"],
    },
    async execute(_id, params) {
      const dir = runtime.store.getArtifactDir(
        String(params.taskId),
        params.role as "pm" | "dev" | "qa",
      );
      const safeName = path.basename(String(params.filename));
      const fullPath = path.join(dir, safeName);
      if (!fs.existsSync(fullPath)) {
        return jsonText({ ok: false, error: `Artifact not found: ${fullPath}` });
      }
      const content = fs.readFileSync(fullPath, "utf8");
      return {
        content: [{ type: "text", text: content }],
        details: { path: fullPath, bytes: Buffer.byteLength(content, "utf8") },
      };
    },
  });
}
