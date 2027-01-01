import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_AUTODEV_CONFIG } from "../../contracts/src/index.ts";
import {
  selectDefaultSessionMode,
  submitWorkerQuestion,
  TaskStore,
} from "../../harness/src/index.ts";
import { LeaderHub } from "../../hub/src/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PI = path.resolve(THIS_DIR, "../../harness/test/mock-pi.mjs");

function initTempGitRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "autodev-async-"));
  for (const dir of [".pi", "PM/.pi", "Dev/.pi", "QA/.pi", "product", "core/harness"]) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(repo, "product/README.md"), "# Product\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "autodev@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "AutoDev"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

describe("Phase 2 Async Orchestration, Bidirectional Q&A Bus & Session Rollover", () => {
  const tempRepos: string[] = [];
  after(() => {
    for (const dir of tempRepos) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("enforces tiered session lifecycle policy (QA always fresh, Dev fixation reset at reworkRound >= 2)", () => {
    assert.equal(selectDefaultSessionMode("qa", 0), "new");
    assert.equal(selectDefaultSessionMode("qa", 2), "new");
    assert.equal(selectDefaultSessionMode("dev", 0), "new");
    assert.equal(selectDefaultSessionMode("dev", 1), "resume");
    assert.equal(selectDefaultSessionMode("dev", 2), "new"); // Fixation Reset!
    assert.equal(selectDefaultSessionMode("dev", 3, undefined, "/tmp/exact-session"), "resume");
    assert.equal(selectDefaultSessionMode("pm", 0), "new");
    assert.equal(selectDefaultSessionMode("pm", 1), "resume");
  });

  it("dispatches Dev asynchronously without blocking Leader, supports live inspect & mid-flight steer, and wakes Leader on completion", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const repo = initTempGitRepo();
    tempRepos.push(repo);
    const config = { ...structuredClone(DEFAULT_AUTODEV_CONFIG), piCommand: MOCK_PI };
    const hub = new LeaderHub({ repoRoot: repo, config, socketPath: path.join(repo, "leader.sock") });

    const leaderEvents: Array<Record<string, unknown>> = [];
    hub.on("leader_event", (ev: Record<string, unknown>) => leaderEvents.push(ev));

    try {
      await hub.start();
      const store = new TaskStore(repo, config.runtimeDir);
      const task = store.createTask({ title: "Async Calc", description: "Build add()" });
      store.transitionTask(task.taskId, "DISCOVERY", "start");
      store.transitionTask(task.taskId, "DEVELOPMENT", "ready");

      // Non-blocking async dispatch returns IMMEDIATELY while Dev runs asynchronously
      const firstTurnReady = new Promise<void>((resolve) => {
        const onProgress = (snap: { runId: string; turns: number }) => {
          if (snap.turns >= 1) {
            hub.getWorkerManager().off("worker_progress", onProgress);
            resolve();
          }
        };
        hub.getWorkerManager().on("worker_progress", onProgress);
      });

      const ack = hub.getWorkerManager().dispatchAsync({
        taskId: task.taskId,
        role: "dev",
        objective: "ASYNC_SLOW implement add()",
        instructions: "Build product/calc.mjs",
        mode: "async",
      });
      assert.equal(ack.status, "running");

      await firstTurnReady;

      // Live progress inspection while running
      const live = hub.getWorkerManager().inspectWorker(ack.runId);
      assert.ok(live);
      assert.equal(live.status, "running");
      assert.ok(live.turns >= 1);

      // Real-time mid-flight steering delivered before Dev finishes!
      const steerRes = await hub.getWorkerManager().steerWorker(ack.runId, "Use addition a + b");
      assert.equal(steerRes.ok, true);

      // Wait for background completion
      const result = await hub.getWorkerManager().waitForRun(ack.runId);
      assert.equal(result.success, true);
      assert.ok(result.commitSha);

      // Verify steered instruction actually took effect in the delivered code
      const deliveredCode = execFileSync("git", ["show", `${result.commitSha}:product/calc.mjs`], {
        cwd: repo,
        encoding: "utf8",
      });
      assert.match(deliveredCode, /steered: Use addition a \+ b/);
      assert.match(deliveredCode, /return a \+ b/);

      // Verify LeaderHub automatically woke Leader with [Worker Finished: ...]
      await new Promise((r) => setTimeout(r, 120));
      const wakeupTexts = leaderEvents
        .filter((e) => e.type === "message_update")
        .map((e) => String((e.assistantMessageEvent as Record<string, unknown>)?.delta ?? ""));
      assert.ok(wakeupTexts.some((t) => t.includes(`[Worker Finished: ${ack.runId}]`)));
    } finally {
      await hub.stop();
    }
  });

  it("handles Fast-Path ask_leader (Leader answers in-place) AND Slow Suspend Path (escalate -> Feishu free-text reply -> resume session)", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const repo = initTempGitRepo();
    tempRepos.push(repo);
    const config = { ...structuredClone(DEFAULT_AUTODEV_CONFIG), piCommand: MOCK_PI };
    const hub = new LeaderHub({ repoRoot: repo, config, socketPath: path.join(repo, "leader.sock") });

    const outboundCards: Array<Record<string, unknown>> = [];
    const leaderDeltas: string[] = [];
    hub.registerSink({
      sendOutbound(msg) {
        outboundCards.push(msg as unknown as Record<string, unknown>);
      },
    });
    hub.on("leader_event", (ev: Record<string, unknown>) => {
      if (ev.type === "message_update") {
        leaderDeltas.push(String((ev.assistantMessageEvent as Record<string, unknown>)?.delta ?? ""));
      }
    });

    try {
      await hub.start();
      const store = new TaskStore(repo, config.runtimeDir);
      const task = store.createTask({
        title: "Order Export",
        description: "Export orders",
        source: { channel: "feishu", chatId: "oc_rd_group", threadId: "om_thread_99" },
      });
      store.transitionTask(task.taskId, "DISCOVERY", "start");
      store.transitionTask(task.taskId, "DEVELOPMENT", "ready");

      // === 1. Fast Path: Dev asks technical question -> Leader answers within 50ms in-place ===
      const fastPromise = submitWorkerQuestion(
        {
          repoRoot: repo,
          taskId: task.taskId,
          runId: "dev-run-fast",
          role: "dev",
          sessionDir: "/tmp/s-fast",
          maxQuestionsPerRun: 5,
          fastPathTimeoutMs: 5_000,
        },
        {
          question: "Password hashing: argon2id or bcrypt?",
          category: "technical_tradeoff",
          blocking: true,
          options: ["argon2id", "bcrypt"],
          recommended: "argon2id",
        },
        0,
        async (_endpoint, body) => {
          const b = body as { question: Parameters<LeaderHub["receiveWorkerQuestion"]>[0]; fastPathTimeoutMs: number };
          return hub.receiveWorkerQuestion(b.question, b.fastPathTimeoutMs);
        },
      );

      await new Promise((r) => setTimeout(r, 60));
      const pendingQs = store.listWorkerQuestions(task.taskId, "pending");
      assert.equal(pendingQs.length, 1);

      const ansRes = await hub.answerWorkerQuestion(pendingQs[0].id, "Use argon2id");
      assert.equal(ansRes.ok, true);
      assert.equal(ansRes.deliveredViaFastPath, true);

      const fastReply = await fastPromise;
      assert.equal(fastReply.status, "answered");
      assert.equal(fastReply.answer, "Use argon2id");

      // === 2. Slow Path: Dev asks business ambiguity -> Leader escalates -> Dev suspends cleanly -> Feishu free-text resolves -> Dev resumes! ===
      const suspendRun = await hub.getWorkerManager().dispatch({
        taskId: task.taskId,
        role: "dev",
        objective: "SUSPEND_FOR_HUMAN export orders",
        instructions: "Build export",
      });
      assert.equal(suspendRun.success, false);
      assert.equal(suspendRun.stopReason, "suspended_for_human");
      assert.ok(suspendRun.resumeSessionDir);

      // Register the escalated question via QuestionBus & escalate to Human (non-blocking!)
      const bizQ = store.createWorkerQuestion({
        taskId: task.taskId,
        runId: suspendRun.runId,
        role: "dev",
        question: "Export > 100k rows: async queue or hard limit 10k?",
        category: "business_ambiguity",
        blocking: true,
        options: ["Async queue", "Limit 10k"],
        recommended: "Async queue",
        resumeSessionDir: suspendRun.resumeSessionDir,
      });

      const escRes = await hub.escalateWorkerQuestionToHuman(bizQ.id);
      assert.equal(escRes.ok, true);
      assert.ok(escRes.decision);
      assert.equal(outboundCards.length, 1);
      assert.equal(store.getTask(task.taskId).state, "AWAITING_DECISION");

      // While Task A awaits human decision, Task B can be accepted without blocking!
      const taskBRes = await hub.submitInboundMessage({
        id: "msg-b",
        channel: "cli",
        senderId: "lgen",
        text: "Start independent Task B",
        timestamp: new Date().toISOString(),
      });
      assert.equal(taskBRes.ok, true);
      assert.equal(taskBRes.routedAs, "prompt");

      // Human replies in the SAME Feishu thread with FREE TEXT (not clicking a button!)
      const freeTextRes = await hub.submitInboundMessage({
        id: "msg-feishu-reply",
        channel: "feishu",
        chatId: "oc_rd_group",
        threadId: "om_thread_99",
        senderId: "ou_alice",
        text: "Limit 5000 rows synchronously for v1",
        timestamp: new Date().toISOString(),
      });
      assert.equal(freeTextRes.ok, true);
      assert.equal(freeTextRes.routedAs, "decision_free_text");
      assert.equal(freeTextRes.resolvedDecisionId, escRes.decision!.id);

      // Verify linked worker question is marked resolved with human's free-text answer
      const updatedQ = store.getWorkerQuestion(task.taskId, bizQ.id);
      assert.equal(updatedQ.status, "resolved");
      assert.equal(updatedQ.answeredBy, "human");
      assert.equal(updatedQ.answer, "Limit 5000 rows synchronously for v1");

      // Leader resumes Dev on exact preserved resumeSessionDir with injectedAnswer!
      store.transitionTask(task.taskId, "DEVELOPMENT", "Human answered via Feishu thread");
      const resumedRun = await hub.getWorkerManager().dispatch({
        taskId: task.taskId,
        role: "dev",
        objective: "SUSPEND_FOR_HUMAN export orders",
        instructions: "Resume with human decision",
        resumeSessionDir: updatedQ.resumeSessionDir,
        injectedAnswer: updatedQ.answer,
      });
      assert.equal(resumedRun.success, true);
      assert.equal(resumedRun.resumeSessionDir, suspendRun.resumeSessionDir);

      const finalCode = execFileSync("git", ["show", `${resumedRun.commitSha}:product/calc.mjs`], {
        cwd: repo,
        encoding: "utf8",
      });
      assert.match(finalCode, /human_answer: Limit 5000 rows synchronously for v1/);
    } finally {
      await hub.stop();
    }
  });

  it("supports Leader session graceful rollover with handoff snapshot and crash-safe pending decision recovery", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const repo = initTempGitRepo();
    tempRepos.push(repo);
    const config = { ...structuredClone(DEFAULT_AUTODEV_CONFIG), piCommand: MOCK_PI };
    const store = new TaskStore(repo, config.runtimeDir);
    const task = store.createTask({
      title: "Billing",
      description: "Billing module",
      source: { channel: "feishu", chatId: "oc_bill", threadId: "om_bill_1" },
    });
    store.transitionTask(task.taskId, "AWAITING_DECISION", "Need approval");
    const pendingDec = store.createDecision(task.taskId, "Enable tax calculation?", [
      "Yes, enable VAT",
      "No, skip for now",
    ]);

    // Start a fresh LeaderHub (simulating daemon restart after crash) -> must hydrate pendingDec from disk!
    const hub = new LeaderHub({ repoRoot: repo, config, socketPath: path.join(repo, "leader.sock") });
    const leaderDeltas: string[] = [];
    hub.on("leader_event", (ev: Record<string, unknown>) => {
      if (ev.type === "message_update") {
        leaderDeltas.push(String((ev.assistantMessageEvent as Record<string, unknown>)?.delta ?? ""));
      }
    });

    try {
      await hub.start();
      assert.equal(hub.getDecisionBus().listPending().length, 1);

      const beforeSession = hub.getLeaderSessionInfo();
      const afterSession = await hub.rotateLeaderSession("context_budget_threshold");
      assert.notEqual(afterSession.sessionId, beforeSession.sessionId);
      assert.equal(afterSession.rotationCount, 1);
      assert.equal(afterSession.turns, 0);

      await new Promise((r) => setTimeout(r, 120));
      assert.ok(leaderDeltas.some((d) => d.includes("Leader Session Handoff Snapshot")));
      assert.ok(leaderDeltas.some((d) => d.includes(pendingDec.id)));

      // Resolve hydrated decision using 1-based numeric index shortcut ("1" -> "Yes, enable VAT")!
      const resolveRes = await hub.submitDecisionResolution({
        decisionId: pendingDec.id,
        selectedOption: "1",
        resolvedBy: "lgen",
        channel: "cli",
      });
      assert.equal(resolveRes.ok, true);
      assert.equal(store.getDecision(task.taskId, pendingDec.id).selectedOption, "Yes, enable VAT");
    } finally {
      await hub.stop();
    }
  });

  it("enforces internal HTTP bridge auth, preserves multi-decision FIFO queue, and auto-recovers crashed Leader", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const repo = initTempGitRepo();
    tempRepos.push(repo);
    const config = {
      ...structuredClone(DEFAULT_AUTODEV_CONFIG),
      piCommand: MOCK_PI,
      leaderSession: { maxTurnsBeforeRollover: 80, maxCompletedTasksBeforeRollover: 1 },
    };
    const hub = new LeaderHub({
      repoRoot: repo,
      config,
      socketPath: path.join(repo, "leader.sock"),
      crashRestartDelayMs: 50,
    });

    const recoveredPromise = new Promise<Record<string, unknown>>((resolve) => {
      hub.once("leader_recovered", (info: Record<string, unknown>) => resolve(info));
    });

    try {
      await hub.start();

      // 1. Internal HTTP bridge rejects missing/wrong token with 401 and accepts valid token
      const unauthRes = await fetch(`${hub.getInternalBaseUrl()}/internal/worker/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(unauthRes.status, 401);

      const authRes = await fetch(`${hub.getInternalBaseUrl()}/internal/worker/inspect`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-autodev-token": hub.getInternalToken(),
        },
        body: JSON.stringify({}),
      });
      assert.equal(authRes.status, 200);

      // 2. Multi-decision FIFO queue in same Feishu thread & slash command is NOT swallowed
      const store = new TaskStore(repo, config.runtimeDir);
      const t1 = store.createTask({
        title: "T1",
        description: "d1",
        source: { channel: "feishu", chatId: "oc_1", threadId: "om_shared" },
      });
      const d1 = store.createDecision(t1.taskId, "Question 1?", ["A", "B"]);
      const d2 = store.createDecision(t1.taskId, "Question 2?", ["C", "D"]);

      await hub.requestHumanDecisionAsync(d1, {
        kind: "decision_request",
        taskId: t1.taskId,
        targetChannel: "feishu",
        chatId: "oc_1",
        threadId: "om_shared",
        title: "Q1",
        body: "Question 1?",
        decisionId: d1.id,
      });
      await hub.requestHumanDecisionAsync(d2, {
        kind: "decision_request",
        taskId: t1.taskId,
        targetChannel: "feishu",
        chatId: "oc_1",
        threadId: "om_shared",
        title: "Q2",
        body: "Question 2?",
        decisionId: d2.id,
      });

      // Slash command in thread must NOT resolve d1!
      const slashRes = await hub.submitInboundMessage({
        id: "m-slash",
        channel: "feishu",
        chatId: "oc_1",
        threadId: "om_shared",
        senderId: "ou_u1",
        text: "/status",
        timestamp: new Date().toISOString(),
      });
      assert.equal(slashRes.ok, true);
      assert.notEqual(slashRes.routedAs, "decision_free_text");
      assert.equal(hub.getDecisionBus().listPending().length, 2);

      // Free-text resolves d1 first, keeping d2 intact in thread queue!
      const ft1 = await hub.submitInboundMessage({
        id: "m-ft1",
        channel: "feishu",
        chatId: "oc_1",
        threadId: "om_shared",
        senderId: "ou_u1",
        text: "A",
        timestamp: new Date().toISOString(),
      });
      assert.equal(ft1.resolvedDecisionId, d1.id);
      assert.equal(hub.getDecisionBus().listPending().length, 1);

      const ft2 = await hub.submitInboundMessage({
        id: "m-ft2",
        channel: "feishu",
        chatId: "oc_1",
        threadId: "om_shared",
        senderId: "ou_u1",
        text: "D",
        timestamp: new Date().toISOString(),
      });
      assert.equal(ft2.resolvedDecisionId, d2.id);
      assert.equal(hub.getDecisionBus().listPending().length, 0);

      // 3. Leader crash self-healing: force Leader exit -> Hub auto-recovers with handoff snapshot
      const sessionBeforeCrash = hub.getLeaderSessionInfo().sessionId;
      await hub.submitInboundMessage({
        id: "m-crash",
        channel: "cli",
        senderId: "lgen",
        text: "CRASH_LEADER_NOW",
        timestamp: new Date().toISOString(),
      });

      const recoveredInfo = await recoveredPromise;
      assert.notEqual(recoveredInfo.sessionId, sessionBeforeCrash);
      assert.equal(recoveredInfo.crashRecoveryCount, 1);

      // After recovery, Leader accepts new messages seamlessly
      const afterCrashRes = await hub.submitInboundMessage({
        id: "m-after",
        channel: "cli",
        senderId: "lgen",
        text: "Are you back?",
        timestamp: new Date().toISOString(),
      });
      assert.equal(afterCrashRes.ok, true);

      // 4. maxCompletedTasksBeforeRollover triggers automatic session rollover
      const rotBefore = hub.getLeaderSessionInfo().rotationCount;
      store.transitionTask(t1.taskId, "DISCOVERY", "d");
      store.transitionTask(t1.taskId, "DEVELOPMENT", "d");
      store.transitionTask(t1.taskId, "ACCEPTANCE", "d");
      store.transitionTask(t1.taskId, "READY_TO_RELEASE", "d");
      store.transitionTask(t1.taskId, "COMPLETED", "done");

      await hub.submitInboundMessage({
        id: "m-trigger-rollover",
        channel: "cli",
        senderId: "lgen",
        text: "ping after task completed",
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(hub.getLeaderSessionInfo().rotationCount > rotBefore);
    } finally {
      await hub.stop();
    }
  });
});
