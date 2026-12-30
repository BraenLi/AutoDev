import fs from "node:fs";
import path from "node:path";
import { loadAutoDevConfig, type TaskState, type WorkerRole } from "../../core/contracts/src/index.ts";
import { TaskStore, WorkerManager, WorktreeManager } from "../../core/harness/src/index.ts";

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
      const manifest = runtime.store.transitionTask(
        String(params.taskId),
        params.toState as TaskState,
        String(params.reason),
        "leader",
      );
      return jsonText(manifest);
    },
  });

  pi.registerTool({
    name: "get_task_snapshot",
    label: "Get Task Snapshot",
    description: "Inspect a task manifest, remaining rework budget, available artifact filenames, and recent ledger events.",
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
    description: "List all tasks tracked by AutoDev along with their current state and rework round.",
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
      return jsonText({ tasks, activeWorkers: runtime.workers.listActiveRuns() });
    },
  });

  pi.registerTool({
    name: "dispatch_worker",
    label: "Dispatch R&D Pi Worker",
    description:
      "Spawn an isolated Pi CLI worker from its root cell (PM/, Dev/, QA/) with layered path-guard and automated Output Contract Gate validation.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        role: { type: "string", enum: ["pm", "dev", "qa"], description: "Worker role to invoke" },
        objective: { type: "string", description: "Concise objective for this run" },
        instructions: { type: "string", description: "Detailed instructions and constraints" },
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
      },
      required: ["taskId", "role", "objective", "instructions"],
    },
    async execute(_id, params) {
      const result = await runtime.workers.dispatch({
        taskId: String(params.taskId),
        role: params.role as WorkerRole,
        objective: String(params.objective),
        instructions: String(params.instructions),
        inputArtifactPaths: Array.isArray(params.inputArtifactPaths)
          ? params.inputArtifactPaths.map(String)
          : undefined,
        commitSha: params.commitSha ? String(params.commitSha) : undefined,
        sessionMode: params.sessionMode as "new" | "resume" | undefined,
      });
      return jsonText(result);
    },
  });

  pi.registerTool({
    name: "steer_worker",
    label: "Steer Running Worker",
    description: "Send a real-time RPC steer instruction to a currently running worker agent.",
    parameters: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Active worker run ID" },
        instruction: { type: "string", description: "Steering instruction to inject immediately" },
      },
      required: ["runId", "instruction"],
    },
    async execute(_id, params) {
      return jsonText(
        await runtime.workers.steerWorker(String(params.runId), String(params.instruction)),
      );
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
      return jsonText(
        await runtime.workers.abortWorker(String(params.runId), String(params.reason)),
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
