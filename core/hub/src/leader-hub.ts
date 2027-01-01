import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import {
  type AutoDevConfig,
  type DecisionRecord,
  type DecisionResolution,
  type DispatchWorkerRequest,
  type HubClientCommand,
  type HubServerEvent,
  type InboundMessage,
  type OutboundMessage,
  type WorkerQuestionRecord,
  type WorkerRunResult,
} from "../../contracts/src/index.ts";
import {
  PiRpcClient,
  releaseTaskDelivery,
  TaskStore,
  WorkerManager,
  WorktreeManager,
  type PiRpcEvent,
  type ReleaseDeliveryRequest,
} from "../../harness/src/index.ts";
import { DecisionBus, makeThreadKey } from "./decision-bus.ts";
import { QuestionBus } from "./question-bus.ts";

export interface OutboundSink {
  sendOutbound(message: OutboundMessage): Promise<void> | void;
  onDecisionResolved?(resolution: DecisionResolution): Promise<void> | void;
}

export interface LeaderHubOptions {
  repoRoot: string;
  config: AutoDevConfig;
  socketPath?: string;
  internalPort?: number;
  crashRestartDelayMs?: number;
  maxCrashRestartsPerMin?: number;
}

export interface LeaderSessionInfo {
  sessionId: string;
  sessionDir: string;
  turns: number;
  rotationCount: number;
  crashRecoveryCount: number;
}

const MAX_INTERNAL_BODY_BYTES = 2 * 1024 * 1024;

export class LeaderHub extends EventEmitter {
  private repoRoot: string;
  private config: AutoDevConfig;
  private socketPath: string;
  private internalPort: number;
  private crashRestartDelayMs: number;
  private maxCrashRestartsPerMin: number;
  private internalToken: string;
  private store: TaskStore;
  private worktrees: WorktreeManager;
  private workers: WorkerManager;
  private decisions: DecisionBus;
  private questions: QuestionBus;
  private leader: PiRpcClient | null = null;
  private socketServer: net.Server | null = null;
  private internalServer: http.Server | null = null;
  private clients = new Set<net.Socket>();
  private sinks = new Set<OutboundSink>();
  private leaderBusy = false;
  private leaderTurns = 0;
  private rotationCount = 0;
  private crashRecoveryCount = 0;
  private completedTasksSinceRollover = 0;
  private knownCompletedTaskIds = new Set<string>();
  private currentLeaderSessionId = "";
  private currentLeaderSessionDir = "";
  private pendingRolloverReason: string | null = null;
  private internalBaseUrl = "";
  private rotating = false;
  private stopping = false;
  private crashTimestamps: number[] = [];
  private crashRestartTimer: NodeJS.Timeout | null = null;

  constructor(options: LeaderHubOptions) {
    super();
    this.repoRoot = path.resolve(options.repoRoot);
    this.config = options.config;
    this.socketPath =
      options.socketPath ?? path.resolve(this.repoRoot, this.config.runtimeDir, "leader.sock");
    this.internalPort = options.internalPort ?? 0;
    this.crashRestartDelayMs = options.crashRestartDelayMs ?? 200;
    this.maxCrashRestartsPerMin = options.maxCrashRestartsPerMin ?? 5;
    this.internalToken = crypto.randomBytes(24).toString("hex");
    this.store = new TaskStore(this.repoRoot, this.config.runtimeDir);
    this.worktrees = new WorktreeManager(this.repoRoot, this.config.runtimeDir);
    this.workers = new WorkerManager(this.repoRoot, this.config, this.store, this.worktrees);
    this.decisions = new DecisionBus(this.store);
    this.questions = new QuestionBus(this.store);

    for (const task of this.store.listTasks()) {
      if (task.state === "COMPLETED") {
        this.knownCompletedTaskIds.add(task.taskId);
      }
    }

    this.workers.on("worker_finished", (result: WorkerRunResult) => {
      if (this.stopping) return;
      void this.handleWorkerFinished(result).catch(() => {});
    });
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  getInternalBaseUrl(): string {
    return this.internalBaseUrl;
  }

  getInternalToken(): string {
    return this.internalToken;
  }

  getWorkerManager(): WorkerManager {
    return this.workers;
  }

  getQuestionBus(): QuestionBus {
    return this.questions;
  }

  getDecisionBus(): DecisionBus {
    return this.decisions;
  }

  getLeaderSessionInfo(): LeaderSessionInfo {
    return {
      sessionId: this.currentLeaderSessionId,
      sessionDir: this.currentLeaderSessionDir,
      turns: this.leaderTurns,
      rotationCount: this.rotationCount,
      crashRecoveryCount: this.crashRecoveryCount,
    };
  }

  isLeaderBusy(): boolean {
    return this.leaderBusy;
  }

  registerSink(sink: OutboundSink): void {
    this.sinks.add(sink);
  }

  unregisterSink(sink: OutboundSink): void {
    this.sinks.delete(sink);
  }

  async start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    try {
      await this.startInternalBridge();
      this.workers.setHubInternalUrl(this.internalBaseUrl, this.internalToken);
      await this.startSocketServer();

      // Crash-safe hydration of pending decisions from disk
      const hydrated = this.decisions.hydratePendingFromStore();
      if (hydrated.length > 0) {
        this.broadcast({
          type: "hub_notice",
          level: "info",
          message: `Recovered ${hydrated.length} pending human decision(s) from disk.`,
        });
      }

      this.startLeaderAgent();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async startInternalBridge(): Promise<void> {
    this.internalServer = http.createServer((req, res) => {
      void this.handleInternalRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.internalServer!.once("error", reject);
      this.internalServer!.listen(this.internalPort, "127.0.0.1", () => {
        const addr = this.internalServer!.address();
        const port = typeof addr === "object" && addr ? addr.port : this.internalPort;
        this.internalBaseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  async notifyHuman(outbound: OutboundMessage): Promise<void> {
    await this.dispatchOutbound(outbound);
  }

  async requestHumanDecision(
    record: DecisionRecord,
    outbound: OutboundMessage,
  ): Promise<DecisionResolution> {
    const threadKey = makeThreadKey(outbound.targetChannel ?? "cli", outbound.chatId, outbound.threadId);
    const waitPromise = this.decisions.registerAndWait(record, outbound, threadKey);
    await this.dispatchOutbound(outbound);
    return waitPromise;
  }

  async requestHumanDecisionAsync(
    record: DecisionRecord,
    outbound: OutboundMessage,
  ): Promise<{ status: "awaiting_human"; decisionId: string; taskId: string }> {
    const threadKey = makeThreadKey(outbound.targetChannel ?? "cli", outbound.chatId, outbound.threadId);
    this.decisions.registerPending(record, outbound, threadKey);
    await this.dispatchOutbound(outbound);
    return {
      status: "awaiting_human",
      decisionId: record.id,
      taskId: record.taskId,
    };
  }

  async receiveWorkerQuestion(
    record: WorkerQuestionRecord,
    fastPathTimeoutMs: number,
  ): Promise<Record<string, unknown>> {
    this.broadcast({ type: "worker_question", question: record as unknown as Record<string, unknown> });

    const wakeText = [
      `[Worker Question: ${record.id}]`,
      `- Task: ${record.taskId} | Role: ${record.role.toUpperCase()} | Run: ${record.runId}`,
      `- Category: ${record.category} | Blocking: ${record.blocking}`,
      `- Question: ${record.question}`,
      record.options.length > 0 ? `- Options: ${record.options.join(" | ")}` : "",
      record.recommended ? `- Recommended: ${record.recommended}` : "",
      record.blocking
        ? `- Action: Call answer_worker_question("${record.id}", answer) for fast-path in-place reply, OR call escalate_question_to_human("${record.id}", ...) to suspend the worker cleanly and ask the human.`
        : "- Action: Non-blocking FYI only; worker continues with its recommended default.",
    ]
      .filter(Boolean)
      .join("\n");

    const fastPathPromise = record.blocking
      ? this.questions.registerAndWaitFastPath(record, fastPathTimeoutMs)
      : null;

    await this.injectSystemEvent(wakeText);

    if (!fastPathPromise) {
      return { status: "noted_non_blocking", questionId: record.id };
    }

    const res = await fastPathPromise;
    return res as unknown as Record<string, unknown>;
  }

  async answerWorkerQuestion(
    questionId: string,
    answer: string,
    answeredBy: "leader" | "human" = "leader",
  ): Promise<{ ok: boolean; record?: WorkerQuestionRecord; deliveredViaFastPath: boolean; error?: string }> {
    return this.questions.answerQuestion(questionId, answer, answeredBy);
  }

  async escalateWorkerQuestionToHuman(
    questionId: string,
    options?: { questionOverride?: string; optionsOverride?: string[] },
  ): Promise<{
    ok: boolean;
    decision?: DecisionRecord;
    suspendedLiveWorker?: boolean;
    error?: string;
  }> {
    const q = this.store.findWorkerQuestionById(questionId);
    if (!q) return { ok: false, error: `Question not found: ${questionId}` };

    const manifest = this.store.getTask(q.taskId);
    const questionText = options?.questionOverride ?? q.question;
    const choiceList =
      options?.optionsOverride && options.optionsOverride.length > 0
        ? options.optionsOverride
        : q.options.length > 0
          ? q.options
          : ["同意推荐方案", "需要调整（请在话题直接回复说明）"];

    const decision = this.store.createDecision(
      q.taskId,
      questionText,
      choiceList,
      q.contextRefs,
      q.id,
    );

    if (manifest.state !== "AWAITING_DECISION") {
      try {
        this.store.transitionTask(
          q.taskId,
          "AWAITING_DECISION",
          `Escalated worker question ${q.id} to human`,
          "leader",
        );
      } catch {
        // ignore if already in terminal or incompatible state
      }
    }

    const escRes = this.questions.escalateQuestion(q.id, decision.id);

    await this.requestHumanDecisionAsync(decision, {
      kind: "decision_request",
      taskId: q.taskId,
      targetChannel: manifest.source.channel,
      chatId: manifest.source.chatId,
      threadId: manifest.source.threadId,
      title: `需要人工决策 (${q.role.toUpperCase()} 提问): ${manifest.title}`,
      body: [
        questionText,
        q.recommended ? `\n**建议方案**：${q.recommended}` : "",
        "\n*(可点击下方按钮确认，或直接在本话题回复自由文本裁决)*",
      ]
        .filter(Boolean)
        .join("\n"),
      decisionId: decision.id,
      options: choiceList.map((opt, idx) => ({
        label: opt,
        value: opt,
        style: idx === 0 ? "primary" : "default",
      })),
      metadata: { parentQuestionId: q.id, contextRefs: q.contextRefs },
    });

    return {
      ok: true,
      decision,
      suspendedLiveWorker: escRes.suspendedLiveWorker,
    };
  }

  private async handleWorkerFinished(result: WorkerRunResult): Promise<void> {
    this.broadcast({ type: "worker_finished", result: result as unknown as Record<string, unknown> });
    this.emit("worker_finished", result);

    const wakeText = [
      `[Worker Finished: ${result.runId}]`,
      `- Task: ${result.taskId} | Role: ${result.role.toUpperCase()}`,
      `- Success: ${result.success} | StopReason: ${result.stopReason}`,
      result.commitSha ? `- CommitSHA: ${result.commitSha}` : "",
      result.verdict ? `- QA Verdict: ${result.verdict}` : "",
      result.suspendedQuestionId
        ? `- SuspendedQuestion: ${result.suspendedQuestionId} (Session preserved at ${result.resumeSessionDir})`
        : "",
      `- Summary: ${result.summary}`,
      result.artifactPaths.length > 0 ? `- Artifacts: ${result.artifactPaths.join(", ")}` : "",
      `- Metrics: turns=${result.metrics.turns}, tools=${result.metrics.toolCalls}, durationMs=${result.metrics.durationMs}`,
    ]
      .filter(Boolean)
      .join("\n");

    await this.injectSystemEvent(wakeText);
  }

  async injectSystemEvent(text: string): Promise<{ ok: boolean; routedAs?: string; error?: string }> {
    if (this.stopping || !this.leader || !this.leader.isRunning()) {
      return { ok: false, error: "Leader Pi agent is not running" };
    }
    try {
      const route = this.leaderBusy ? "follow_up" : "prompt";
      const res =
        route === "follow_up" ? await this.leader.followUp(text) : await this.leader.prompt(text);
      return { ok: res.success, routedAs: route, error: res.error };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  buildLeaderHandoffSnapshot(reason: string): string {
    const tasks = this.store.listTasks();
    const activeTasks = tasks.filter((t) => t.state !== "COMPLETED" && t.state !== "CANCELLED");
    const recentCompleted = tasks.filter((t) => t.state === "COMPLETED").slice(0, 5);
    const activeWorkers = this.workers.listActiveWorkers();
    const pendingDecisions = this.decisions.listPending().map((p) => p.record);
    const pendingQuestions = this.store.listWorkerQuestions(undefined, "pending");
    const escalatedQuestions = this.store.listWorkerQuestions(undefined, "escalated");

    return [
      `# Leader Session Handoff Snapshot (Rollover #${this.rotationCount + 1})`,
      `- Reason: ${reason}`,
      `- Timestamp: ${new Date().toISOString()}`,
      "",
      "## Active Tasks",
      activeTasks.length === 0
        ? "- None"
        : activeTasks
            .map(
              (t) =>
                `- ${t.taskId} [${t.state}] rework=${t.reworkRound}/${t.maxReworkRounds} sha=${t.latestCommitSha ?? "none"} title="${t.title}"`,
            )
            .join("\n"),
      "",
      "## Running Background Workers (Still Alive in LeaderHub)",
      activeWorkers.length === 0
        ? "- None"
        : activeWorkers
            .map(
              (w) =>
                `- ${w.runId} (${w.role.toUpperCase()} for ${w.taskId}) turns=${w.turns} tools=${w.toolCalls} last=${w.lastEventType}`,
            )
            .join("\n"),
      "",
      "## Pending Human Decisions",
      pendingDecisions.length === 0
        ? "- None"
        : pendingDecisions.map((d) => `- ${d.id} (${d.taskId}): ${d.question}`).join("\n"),
      "",
      "## Pending / Escalated Worker Questions",
      pendingQuestions.length + escalatedQuestions.length === 0
        ? "- None"
        : [...pendingQuestions, ...escalatedQuestions]
            .map((q) => `- ${q.id} [${q.status}] (${q.taskId}/${q.role}): ${q.question}`)
            .join("\n"),
      "",
      "## Recently Completed Tasks",
      recentCompleted.length === 0
        ? "- None"
        : recentCompleted.map((t) => `- ${t.taskId}: ${t.title} (${t.latestCommitSha ?? "n/a"})`).join("\n"),
      "",
      "Resume orchestration seamlessly from this verified disk state. No need to re-dispatch workers that are still running.",
    ].join("\n");
  }

  async rotateLeaderSession(reason = "manual"): Promise<LeaderSessionInfo> {
    const previousSessionId = this.currentLeaderSessionId;
    const snapshot = this.buildLeaderHandoffSnapshot(reason);

    this.rotating = true;
    try {
      if (this.leader) {
        await this.leader.stop();
        this.leader = null;
      }

      this.rotationCount += 1;
      this.leaderTurns = 0;
      this.completedTasksSinceRollover = 0;
      this.leaderBusy = false;
      this.pendingRolloverReason = null;

      this.startLeaderAgent(true);
    } finally {
      this.rotating = false;
    }

    await this.injectSystemEvent(snapshot);

    // Record rollover in active task ledgers for auditability
    for (const t of this.store.listTasks()) {
      if (t.state !== "COMPLETED" && t.state !== "CANCELLED") {
        this.store.appendLedger(t.taskId, "hub", "leader_session_rotated", {
          previousSessionId,
          newSessionId: this.currentLeaderSessionId,
          reason,
        });
      }
    }

    this.broadcast({
      type: "hub_notice",
      level: "info",
      message: `Leader session rotated (${previousSessionId || "init"} -> ${this.currentLeaderSessionId}, reason=${reason}). Active background workers preserved.`,
    });

    return this.getLeaderSessionInfo();
  }

  private checkCompletedTaskRolloverThreshold(): void {
    const threshold = this.config.leaderSession.maxCompletedTasksBeforeRollover;
    if (threshold <= 0) return;
    let newlyCompleted = 0;
    for (const task of this.store.listTasks()) {
      if (task.state === "COMPLETED" && !this.knownCompletedTaskIds.has(task.taskId)) {
        this.knownCompletedTaskIds.add(task.taskId);
        newlyCompleted += 1;
      }
    }
    if (newlyCompleted > 0) {
      this.completedTasksSinceRollover += newlyCompleted;
      if (this.completedTasksSinceRollover >= threshold && !this.pendingRolloverReason) {
        this.pendingRolloverReason = `maxCompletedTasksBeforeRollover (${threshold}) reached`;
      }
    }
  }

  private scheduleLeaderCrashRecovery(code: number | null, signal: string | null): void {
    if (this.stopping || this.rotating || this.crashRestartTimer) return;

    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < 60_000);
    if (this.crashTimestamps.length >= this.maxCrashRestartsPerMin) {
      this.broadcast({
        type: "hub_notice",
        level: "error",
        message: `Leader Pi crashed ${this.crashTimestamps.length} times within 60s; auto-recovery paused to prevent crash loop.`,
      });
      return;
    }

    this.crashTimestamps.push(now);
    const delayMs = Math.min(
      this.crashRestartDelayMs * 2 ** (this.crashTimestamps.length - 1),
      5_000,
    );

    this.broadcast({
      type: "hub_notice",
      level: "warn",
      message: `Leader Pi exited unexpectedly (code=${String(code)}, signal=${String(signal)}). Auto-recovering in ${delayMs}ms...`,
    });

    this.crashRestartTimer = setTimeout(() => {
      this.crashRestartTimer = null;
      if (this.stopping) return;
      void this.recoverLeaderAfterCrash(code, signal);
    }, delayMs);
  }

  private async recoverLeaderAfterCrash(
    code: number | null,
    signal: string | null,
  ): Promise<void> {
    const previousSessionId = this.currentLeaderSessionId;
    const reason = `leader_crash_recovery(code=${String(code)},signal=${String(signal)})`;
    const snapshot = this.buildLeaderHandoffSnapshot(reason);

    this.rotating = true;
    try {
      this.leader = null;
      this.leaderBusy = false;
      this.leaderTurns = 0;
      this.pendingRolloverReason = null;
      this.crashRecoveryCount += 1;
      this.startLeaderAgent(true);
    } finally {
      this.rotating = false;
    }

    await this.injectSystemEvent(snapshot);

    this.broadcast({
      type: "hub_notice",
      level: "info",
      message: `Leader Pi auto-recovered (${previousSessionId || "init"} -> ${this.currentLeaderSessionId}). State restored from disk snapshot.`,
    });
    this.emit("leader_recovered", this.getLeaderSessionInfo());
  }

  private async handleInternalRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405).end("Method Not Allowed");
      return;
    }

    const tokenHeader = req.headers["x-autodev-token"];
    const providedToken = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    if (!providedToken || providedToken !== this.internalToken) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized internal bridge request" }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_INTERNAL_BODY_BYTES) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Request body too large" }));
        return;
      }
      chunks.push(buf);
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Invalid JSON body" }));
      return;
    }

    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    const sendJson = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    try {
      if (pathname === "/internal/notify") {
        await this.notifyHuman(body as unknown as OutboundMessage);
        return sendJson(200, { ok: true });
      }

      if (pathname === "/internal/decision") {
        const record = body.decision as DecisionRecord;
        const outbound = body.outbound as OutboundMessage;
        const resolution = await this.requestHumanDecision(record, outbound);
        return sendJson(200, { ok: true, resolution });
      }

      if (pathname === "/internal/decision-async") {
        const record = body.decision as DecisionRecord;
        const outbound = body.outbound as OutboundMessage;
        const ack = await this.requestHumanDecisionAsync(record, outbound);
        return sendJson(200, { ok: true, ...ack });
      }

      if (pathname === "/internal/worker-question") {
        const record = body.question as WorkerQuestionRecord;
        const fastPathTimeoutMs = Number(body.fastPathTimeoutMs ?? 0);
        const reply = await this.receiveWorkerQuestion(record, fastPathTimeoutMs);
        return sendJson(200, reply);
      }

      if (pathname === "/internal/worker/dispatch") {
        const request = body as unknown as DispatchWorkerRequest;
        if (request.mode === "sync") {
          const result = await this.workers.dispatch(request);
          return sendJson(200, result);
        }
        const ack = this.workers.dispatchAsync({ ...request, mode: "async" });
        return sendJson(200, ack);
      }

      if (pathname === "/internal/worker/inspect") {
        const runId = body.runId ? String(body.runId) : undefined;
        if (runId) {
          return sendJson(200, { ok: true, snapshot: this.workers.inspectWorker(runId) });
        }
        return sendJson(200, { ok: true, workers: this.workers.listActiveWorkers() });
      }

      if (pathname === "/internal/worker/steer") {
        const out = await this.workers.steerWorker(String(body.runId), String(body.instruction));
        return sendJson(200, out);
      }

      if (pathname === "/internal/worker/abort") {
        const out = await this.workers.abortWorker(String(body.runId), String(body.reason));
        return sendJson(200, out);
      }

      if (pathname === "/internal/question/list") {
        const taskId = body.taskId ? String(body.taskId) : undefined;
        const status = body.status as WorkerQuestionRecord["status"] | undefined;
        return sendJson(200, { ok: true, questions: this.store.listWorkerQuestions(taskId, status) });
      }

      if (pathname === "/internal/question/answer") {
        const out = await this.answerWorkerQuestion(
          String(body.questionId),
          String(body.answer),
          "leader",
        );
        return sendJson(200, out);
      }

      if (pathname === "/internal/question/escalate") {
        const out = await this.escalateWorkerQuestionToHuman(String(body.questionId), {
          questionOverride: body.questionOverride ? String(body.questionOverride) : undefined,
          optionsOverride: Array.isArray(body.optionsOverride)
            ? body.optionsOverride.map(String)
            : undefined,
        });
        return sendJson(200, out);
      }

      if (pathname === "/internal/task/release") {
        const out = releaseTaskDelivery(
          this.store,
          this.worktrees,
          this.config,
          body as unknown as ReleaseDeliveryRequest,
        );
        if (out.ok) {
          this.checkCompletedTaskRolloverThreshold();
        }
        return sendJson(200, out);
      }

      if (pathname === "/internal/task/cleanup-worktrees") {
        this.worktrees.cleanupTaskWorktrees(String(body.taskId));
        return sendJson(200, { ok: true });
      }

      return sendJson(404, { ok: false, error: `Unknown internal route: ${pathname}` });
    } catch (err) {
      return sendJson(500, { ok: false, error: (err as Error).message });
    }
  }

  private async startSocketServer(): Promise<void> {
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }

    this.socketServer = net.createServer((socket) => {
      this.clients.add(socket);
      const rl = readline.createInterface({ input: socket });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const cmd = JSON.parse(trimmed) as HubClientCommand;
          void this.handleClientCommand(socket, cmd);
        } catch (err) {
          this.sendToSocket(socket, {
            type: "ack",
            ok: false,
            error: `Invalid JSON frame: ${(err as Error).message}`,
          });
        }
      });

      socket.on("close", () => {
        rl.close();
        this.clients.delete(socket);
      });
      socket.on("error", () => {
        this.clients.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.socketServer!.once("error", reject);
      this.socketServer!.listen(this.socketPath, () => resolve());
    });
  }

  private startLeaderAgent(forceNewSessionDir = false): void {
    const leaderConfigDir = path.join(this.repoRoot, ".pi");
    const sessionsBase = path.resolve(this.repoRoot, this.config.runtimeDir, "sessions", "leader");
    fs.mkdirSync(sessionsBase, { recursive: true });

    if (forceNewSessionDir || !this.currentLeaderSessionDir) {
      const id = `leader-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
      this.currentLeaderSessionId = id;
      this.currentLeaderSessionDir = path.join(sessionsBase, id);
    }
    fs.mkdirSync(this.currentLeaderSessionDir, { recursive: true });

    const args = [
      "--mode",
      "rpc",
      "--approve",
      "--session-dir",
      this.currentLeaderSessionDir,
      "--tools",
      "read,write,edit",
    ];
    if (this.config.models.leader && this.config.models.leader.trim().length > 0) {
      args.push("--model", this.config.models.leader.trim());
    }

    this.leader = new PiRpcClient({
      command: this.config.piCommand,
      args,
      cwd: this.repoRoot,
      env: {
        PI_CODING_AGENT_DIR: leaderConfigDir,
        AUTODEV_REPO_ROOT: this.repoRoot,
        AUTODEV_HUB_INTERNAL_URL: this.internalBaseUrl,
        AUTODEV_HUB_INTERNAL_TOKEN: this.internalToken,
      },
    });

    const spawnedLeader = this.leader;

    spawnedLeader.on("event", (event: PiRpcEvent) => {
      if (event.type === "agent_start") this.leaderBusy = true;
      if (event.type === "turn_start") {
        this.leaderTurns += 1;
        if (this.leaderTurns >= this.config.leaderSession.maxTurnsBeforeRollover) {
          this.pendingRolloverReason = `maxTurnsBeforeRollover (${this.config.leaderSession.maxTurnsBeforeRollover}) reached`;
        }
      }
      if (event.type === "agent_end") {
        this.leaderBusy = false;
        this.checkCompletedTaskRolloverThreshold();
        if (this.pendingRolloverReason) {
          const reason = this.pendingRolloverReason;
          this.pendingRolloverReason = null;
          void this.rotateLeaderSession(reason);
        }
      }
      this.broadcast({ type: "leader_event", event });
      this.emit("leader_event", event);
    });

    spawnedLeader.on("stderr", (text: string) => {
      this.broadcast({ type: "hub_notice", level: "warn", message: text.trim() });
    });

    spawnedLeader.on("exit", ({ code, signal }: { code: number | null; signal: string | null }) => {
      if (this.leader !== spawnedLeader) return;
      this.leaderBusy = false;
      this.broadcast({
        type: "hub_notice",
        level: "error",
        message: `Leader Pi process exited (code=${String(code)}, signal=${String(signal)})`,
      });
      if (!this.stopping && !this.rotating) {
        this.scheduleLeaderCrashRecovery(code, signal);
      }
    });

    spawnedLeader.start();
  }

  async submitInboundMessage(
    msg: InboundMessage,
  ): Promise<{ ok: boolean; routedAs?: string; resolvedDecisionId?: string; error?: string }> {
    if (!this.leader || !this.leader.isRunning()) {
      return { ok: false, error: "Leader Pi agent is not running" };
    }

    // Free-text resolution: if human replies directly in a Feishu thread with a pending decision,
    // resolve it automatically unless it is a slash command or targets a different task.
    const trimmedText = msg.text.trim();
    const pendingInThread = !trimmedText.startsWith("/")
      ? this.decisions.findPendingDecisionByThread(msg.channel, msg.chatId, msg.threadId)
      : null;
    if (pendingInThread && (!msg.taskId || msg.taskId === pendingInThread.taskId)) {
      const res = await this.submitDecisionResolution({
        decisionId: pendingInThread.id,
        selectedOption: msg.text,
        comment: "Resolved via free-text thread reply",
        resolvedBy: msg.senderId,
        channel: msg.channel,
      });
      if (res.ok) {
        return {
          ok: true,
          routedAs: "decision_free_text",
          resolvedDecisionId: pendingInThread.id,
        };
      }
    }

    const decorated = this.formatInboundForLeader(msg);
    const desiredMode = msg.mode ?? "auto";
    const route = desiredMode === "auto" ? (this.leaderBusy ? "steer" : "prompt") : desiredMode;

    const res =
      route === "steer"
        ? await this.leader.steer(decorated)
        : route === "follow_up"
          ? await this.leader.followUp(decorated)
          : await this.leader.prompt(decorated);

    return { ok: res.success, routedAs: route, error: res.error };
  }

  async submitDecisionResolution(
    resolution: DecisionResolution,
  ): Promise<{ ok: boolean; record?: DecisionRecord; error?: string }> {
    const res = this.decisions.resolveDecision(resolution);
    if (!res.ok || !res.record) return { ok: false, error: res.error };

    const finalOption = res.normalizedOption ?? resolution.selectedOption;
    const finalResolution: DecisionResolution = {
      ...resolution,
      selectedOption: finalOption,
    };

    // If this decision came from an escalated worker question, mark that question resolved too!
    let linkedQuestion: WorkerQuestionRecord | null = null;
    if (res.record.parentQuestionId) {
      const qRes = this.questions.answerQuestion(res.record.parentQuestionId, finalOption, "human");
      linkedQuestion = qRes.record ?? null;
    }

    this.broadcast({ type: "decision_resolved", resolution: finalResolution });
    for (const sink of this.sinks) {
      if (sink.onDecisionResolved) {
        await sink.onDecisionResolved(finalResolution);
      }
    }

    // Wake Leader asynchronously so non-blocking decisions resume the task immediately!
    const wakeLines = [
      `[Human Decision Resolved: ${res.record.id}]`,
      `- Task: ${res.record.taskId}`,
      `- Selected / Reply: ${finalOption}`,
      `- Resolved By: ${finalResolution.resolvedBy} via ${finalResolution.channel}`,
      finalResolution.comment ? `- Note: ${finalResolution.comment}` : "",
    ];
    if (linkedQuestion) {
      wakeLines.push(
        `- Linked Worker Question: ${linkedQuestion.id} (${linkedQuestion.role.toUpperCase()})`,
        linkedQuestion.resumeSessionDir
          ? `- Resume Worker Session: dispatch_worker(taskId="${linkedQuestion.taskId}", role="${linkedQuestion.role}", resumeSessionDir="${linkedQuestion.resumeSessionDir}", injectedAnswer="${finalOption}")`
          : "",
      );
    }

    await this.injectSystemEvent(wakeLines.filter(Boolean).join("\n"));
    return { ok: true, record: res.record };
  }

  private async dispatchOutbound(message: OutboundMessage): Promise<void> {
    this.broadcast({ type: "outbound", message });
    for (const sink of this.sinks) {
      await sink.sendOutbound(message);
    }
  }

  private formatInboundForLeader(msg: InboundMessage): string {
    const meta = [
      `channel=${msg.channel}`,
      `sender=${msg.senderId}`,
      msg.chatId ? `chatId=${msg.chatId}` : "",
      msg.threadId ? `threadId=${msg.threadId}` : "",
      msg.taskId ? `taskId=${msg.taskId}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    return `[Inbound: ${meta}]\n${msg.text}`;
  }

  private async handleClientCommand(socket: net.Socket, cmd: HubClientCommand): Promise<void> {
    try {
      if (cmd.type === "send_message") {
        const res = await this.submitInboundMessage(cmd.message);
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: res.ok,
          data: { routedAs: res.routedAs, resolvedDecisionId: res.resolvedDecisionId },
          error: res.error,
        });
        return;
      }

      if (cmd.type === "resolve_decision") {
        const res = await this.submitDecisionResolution(cmd.resolution);
        this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: res.ok, error: res.error });
        return;
      }

      if (cmd.type === "abort_leader") {
        if (!this.leader?.isRunning()) {
          this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: false, error: "Leader not running" });
          return;
        }
        const res = await this.leader.abort();
        this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: res.success, error: res.error });
        return;
      }

      if (cmd.type === "get_status") {
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: true,
          data: {
            leaderRunning: Boolean(this.leader?.isRunning()),
            leaderBusy: this.leaderBusy,
            leaderSession: this.getLeaderSessionInfo(),
            connectedClients: this.clients.size,
            activeWorkers: this.workers.listActiveWorkers().length,
            pendingDecisions: this.decisions.listPending().length,
            pendingQuestions: this.store.listWorkerQuestions(undefined, "pending").length,
            tasks: this.store.listTasks().map((t) => ({
              taskId: t.taskId,
              title: t.title,
              state: t.state,
              reworkRound: t.reworkRound,
            })),
          },
        });
        return;
      }

      if (cmd.type === "list_decisions") {
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: true,
          data: this.decisions.listPending().map((p) => p.record),
        });
        return;
      }

      if (cmd.type === "list_workers") {
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: true,
          data: this.workers.listActiveWorkers(),
        });
        return;
      }

      if (cmd.type === "list_questions") {
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: true,
          data: this.store.listWorkerQuestions(),
        });
        return;
      }

      if (cmd.type === "rotate_leader_session") {
        const info = await this.rotateLeaderSession(cmd.reason ?? "cli_command");
        this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: true, data: info });
        return;
      }
    } catch (err) {
      this.sendToSocket(socket, {
        id: cmd.id,
        type: "ack",
        ok: false,
        error: (err as Error).message,
      });
    }
  }

  private sendToSocket(socket: net.Socket, event: HubServerEvent): void {
    if (!socket.destroyed) {
      socket.write(JSON.stringify(event) + "\n");
    }
  }

  private broadcast(event: HubServerEvent): void {
    const frame = JSON.stringify(event) + "\n";
    for (const client of this.clients) {
      if (!client.destroyed) {
        client.write(frame);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.crashRestartTimer) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }
    this.decisions.cancelAll("LeaderHub shutting down");
    this.questions.cancelAll("LeaderHub shutting down");
    await this.workers.stopAll();

    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();

    if (this.leader) {
      await this.leader.stop();
      this.leader = null;
    }
    if (this.socketServer) {
      await new Promise<void>((resolve) => this.socketServer!.close(() => resolve()));
      this.socketServer = null;
    }
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }
    if (this.internalServer) {
      this.internalServer.closeAllConnections();
      await new Promise<void>((resolve) => this.internalServer!.close(() => resolve()));
      this.internalServer = null;
    }
  }
}
