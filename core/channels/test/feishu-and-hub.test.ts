import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_AUTODEV_CONFIG } from "../../contracts/src/index.ts";
import { TaskStore } from "../../harness/src/index.ts";
import { LeaderHub } from "../../hub/src/index.ts";
import {
  buildFeishuInteractiveCard,
  parseFeishuCardAction,
  parseFeishuWebhookEvent,
} from "../src/im/feishu-adapter.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PI = path.resolve(THIS_DIR, "../../harness/test/mock-pi.mjs");

describe("Feishu Channel Adapter protocol & card builder", () => {
  const cfg = {
    verificationToken: "secret-token",
    allowedChatIds: ["oc_team_rd"],
    allowedOpenIds: ["ou_alice"],
  };

  it("handles Feishu url_verification challenge and validates token", () => {
    const ok = parseFeishuWebhookEvent(
      { type: "url_verification", token: "secret-token", challenge: "xyz-123" },
      cfg,
    );
    assert.equal(ok.challenge, "xyz-123");

    const bad = parseFeishuWebhookEvent(
      { type: "url_verification", token: "wrong", challenge: "xyz-123" },
      cfg,
    );
    assert.ok(bad.unauthorized);
  });

  it("parses im.message.receive_v1, strips @mention, and preserves threadId", () => {
    const parsed = parseFeishuWebhookEvent(
      {
        header: { token: "secret-token", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_alice" } },
          message: {
            chat_id: "oc_team_rd",
            message_id: "om_msg_2",
            root_id: "om_root_1",
            content: JSON.stringify({ text: "@_user_1 请开发订单导出接口" }),
          },
        },
      },
      cfg,
    );

    assert.ok(parsed.inbound);
    assert.equal(parsed.inbound.channel, "feishu");
    assert.equal(parsed.inbound.threadId, "om_root_1");
    assert.equal(parsed.inbound.text, "请开发订单导出接口");
  });

  it("builds Feishu decision interactive card and parses button callback", () => {
    const card = buildFeishuInteractiveCard({
      kind: "decision_request",
      taskId: "TASK-001",
      title: "确认导出格式",
      body: "PM 建议优先支持 XLSX，是否确认？",
      decisionId: "DEC-999",
      options: [
        { label: "确认 XLSX", value: "XLSX", style: "primary" },
        { label: "改为 CSV", value: "CSV", style: "default" },
      ],
    });

    assert.equal((card.header as Record<string, unknown>).template, "orange");

    const callback = parseFeishuCardAction(
      {
        token: "secret-token",
        open_id: "ou_alice",
        action: {
          value: {
            action: "resolve_decision",
            decisionId: "DEC-999",
            taskId: "TASK-001",
            selectedOption: "XLSX",
          },
        },
      },
      cfg,
    );

    assert.equal(callback.resolution?.decisionId, "DEC-999");
    assert.equal(callback.resolution?.selectedOption, "XLSX");
    assert.equal(callback.resolution?.channel, "feishu");
    assert.ok(callback.updatedCard);
  });
});

describe("LeaderHub single-authoritative session + DecisionBus across CLI & Feishu", () => {
  it("routes CLI & Feishu messages to Leader Pi RPC and resolves pending decisions across channels", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autodev-hub-"));
    fs.mkdirSync(path.join(tmpDir, ".pi"), { recursive: true });

    const config = {
      ...structuredClone(DEFAULT_AUTODEV_CONFIG),
      piCommand: MOCK_PI,
    };
    const socketPath = path.join(tmpDir, "leader.sock");
    const hub = new LeaderHub({ repoRoot: tmpDir, config, socketPath });

    const outboundEvents: unknown[] = [];
    const leaderEvents: Array<Record<string, unknown>> = [];
    const resolvedNotifications: unknown[] = [];

    hub.registerSink({
      sendOutbound(msg) {
        outboundEvents.push(msg);
      },
      onDecisionResolved(res) {
        resolvedNotifications.push(res);
      },
    });
    hub.on("leader_event", (ev: Record<string, unknown>) => {
      leaderEvents.push(ev);
    });

    try {
      await hub.start();
      assert.equal(fs.existsSync(socketPath), true);

      // 1. Submit an inbound CLI message to the single authoritative Leader Pi RPC
      const routeRes = await hub.submitInboundMessage({
        id: "m1",
        channel: "cli",
        senderId: "lgen",
        text: "Build payment service",
        timestamp: new Date().toISOString(),
      });
      assert.equal(routeRes.ok, true);
      assert.equal(routeRes.routedAs, "prompt");

      await new Promise((r) => setTimeout(r, 120));
      assert.ok(leaderEvents.some((e) => e.type === "message_update"));
      assert.ok(leaderEvents.some((e) => e.type === "agent_end"));

      // 2. Leader requests human decision -> broadcast to sinks -> Feishu card callback resolves it
      const store = new TaskStore(tmpDir, config.runtimeDir);
      const task = store.createTask({
        title: "Payment",
        description: "desc",
        source: { channel: "feishu", chatId: "oc_team_rd", threadId: "om_root_1" },
      });
      const decision = store.createDecision(task.taskId, "Approve release?", ["Approve", "Hold"]);

      const decisionPromise = hub.requestHumanDecision(decision, {
        kind: "decision_request",
        taskId: task.taskId,
        targetChannel: "feishu",
        chatId: "oc_team_rd",
        threadId: "om_root_1",
        title: "Release Approval",
        body: "Approve release?",
        decisionId: decision.id,
        options: [{ label: "Approve", value: "Approve", style: "primary" }],
      });

      await new Promise((r) => setTimeout(r, 50));
      assert.equal(outboundEvents.length, 1);

      // Resolve via Feishu callback
      const resolveRes = await hub.submitDecisionResolution({
        decisionId: decision.id,
        selectedOption: "Approve",
        resolvedBy: "ou_alice",
        channel: "feishu",
      });
      assert.equal(resolveRes.ok, true);

      const resolution = await decisionPromise;
      assert.equal(resolution.selectedOption, "Approve");
      assert.equal(resolution.channel, "feishu");
      assert.equal(resolvedNotifications.length, 1);

      // Verify Unix Socket server accepts clients cleanly when permitted by host OS
      await new Promise<void>((resolve) => {
        const socket = net.createConnection(socketPath);
        socket.once("error", () => {
          socket.destroy();
          resolve();
        });
        socket.once("connect", () => {
          const rl = readline.createInterface({ input: socket });
          rl.once("line", (line) => {
            const ack = JSON.parse(line) as Record<string, unknown>;
            assert.equal(ack.type, "ack");
            assert.equal(ack.ok, true);
            rl.close();
            socket.destroy();
            resolve();
          });
          socket.write(JSON.stringify({ id: "s1", type: "get_status" }) + "\n");
        });
      });
    } finally {
      await hub.stop();
    }
  });
});
