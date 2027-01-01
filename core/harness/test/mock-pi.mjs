#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

// Realistic mock of `pi --mode rpc` used for deterministic harness, evolution, async & hub tests.
const role = process.env.AUTODEV_ROLE ?? "leader";
const mode = process.env.AUTODEV_MODE ?? "task";
const cellDir = process.env.AUTODEV_CELL_DIR;
const taskId = process.env.AUTODEV_TASK_ID ?? "TASK-MOCK";
const runId = process.env.AUTODEV_RUN_ID ?? "run-mock";
const workOrderPath = process.env.AUTODEV_WORK_ORDER_PATH;

const rl = readline.createInterface({ input: process.stdin });
let steeredMessages = [];

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function handlePm(workOrder, isFollowUp) {
  const outDir = workOrder.expectedOutputDir;
  fs.mkdirSync(outDir, { recursive: true });

  if (!isFollowUp) {
    fs.writeFileSync(path.join(outDir, "PRD.md"), "# Calculator PRD\nSupport add(a,b).\n", "utf8");
    fs.writeFileSync(path.join(outDir, "open-questions.md"), "No blocking open questions.\n", "utf8");
    fs.writeFileSync(
      path.join(outDir, "acceptance-criteria.json"),
      JSON.stringify(
        {
          task_id: taskId,
          version: "1.0",
          criteria: [
            {
              id: "AC-001",
              description: "add(2, 3) returns 5",
              verification_type: "unit",
              expected_behavior: "5",
              priority: "must",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
  } else {
    fs.writeFileSync(
      path.join(outDir, "task-dag.json"),
      JSON.stringify(
        {
          task_id: taskId,
          nodes: [{ id: "N1", title: "Implement add()", depends_on: [], ac_ids: ["AC-001"] }],
        },
        null,
        2,
      ),
      "utf8",
    );
  }
}

function handleDev(workOrder) {
  const outDir = workOrder.expectedOutputDir;
  fs.mkdirSync(outDir, { recursive: true });
  const cwd = process.cwd();

  // Simulate clean suspension when Dev escalates a question to human (before resume with injectedAnswer)
  if (workOrder.objective.includes("SUSPEND_FOR_HUMAN") && !workOrder.injectedAnswer) {
    const markerPath = path.join(path.dirname(workOrderPath), `${runId}.suspended.json`);
    fs.writeFileSync(
      markerPath,
      JSON.stringify(
        {
          questionId: "Q-mock-suspend",
          reason: "Escalated to human for export limit clarification",
        },
        null,
        2,
      ),
      "utf8",
    );
    return;
  }

  const baseSha = execFileSync("git", ["rev-parse", "main"], { cwd, encoding: "utf8" }).trim();

  const note = workOrder.injectedAnswer
    ? `// human_answer: ${workOrder.injectedAnswer}\n`
    : steeredMessages.length > 0
      ? `// steered: ${steeredMessages.join(" | ")}\n`
      : "";

  const code =
    workOrder.reworkRound === 0 && !workOrder.injectedAnswer && steeredMessages.length === 0
      ? `${note}export function add(a, b) { return a - b; }\n`
      : `${note}export function add(a, b) { return a + b; }\n`;

  // Persist argv/session metadata for test verification of --continue & sessionDir
  fs.writeFileSync(
    path.join(outDir, `run-meta-r${workOrder.reworkRound}.json`),
    JSON.stringify({
      runId,
      sessionDir: process.env.AUTODEV_SESSION_DIR ?? "",
      hasContinueFlag: process.argv.includes("--continue"),
      continueEnv: process.env.AUTODEV_CONTINUE_SESSION ?? "",
    }),
    "utf8",
  );

  const productDir = path.join(cwd, "product");
  fs.mkdirSync(productDir, { recursive: true });
  fs.writeFileSync(path.join(productDir, "calc.mjs"), code, "utf8");

  execFileSync("git", ["add", "product/calc.mjs"], { cwd });
  execFileSync("git", ["commit", "-m", `feat: calc round ${workOrder.reworkRound}`], { cwd });
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();

  fs.writeFileSync(path.join(outDir, "design.md"), "# Design\nExport add(a,b) in product/calc.mjs.\n", "utf8");
  fs.writeFileSync(path.join(outDir, "self-test-report.md"), "Self test ran.\n", "utf8");
  fs.writeFileSync(
    path.join(outDir, "delivery-manifest.json"),
    JSON.stringify(
      {
        task_id: taskId,
        branch: `autodev/${taskId}`,
        base_sha: baseSha,
        commit_sha: commitSha,
        changed_files: ["product/calc.mjs"],
        build_command: "true",
        test_command: "node -e 'import(\"./product/calc.mjs\")'",
        ac_mapping: { "AC-001": ["product/calc.mjs"] },
      },
      null,
      2,
    ),
    "utf8",
  );
}

function handleQa(workOrder) {
  const outDir = workOrder.expectedOutputDir;
  fs.mkdirSync(outDir, { recursive: true });
  const cwd = process.cwd();
  const content = fs.readFileSync(path.join(cwd, "product/calc.mjs"), "utf8");
  const passed = content.includes("a + b");

  fs.writeFileSync(path.join(outDir, "test-plan.md"), "# Test Plan\nVerify add(2,3) === 5.\n", "utf8");
  fs.writeFileSync(
    path.join(outDir, "acceptance-report.json"),
    JSON.stringify(
      {
        task_id: taskId,
        tested_commit_sha: workOrder.commitSha,
        verdict: passed ? "PASS" : "FAIL",
        summary: passed ? "All AC passed" : "AC-001 failed: subtraction bug",
        ac_results: [
          {
            ac_id: "AC-001",
            status: passed ? "passed" : "failed",
            evidence: passed ? "add(2,3)=5" : "add(2,3)=-1",
          },
        ],
        quality_metrics: {
          tests_total: 1,
          tests_passed: passed ? 1 : 0,
          tests_failed: passed ? 0 : 1,
          build_passed: true,
          security_issues: 0,
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(outDir, "defects.json"),
    JSON.stringify(
      {
        task_id: taskId,
        tested_commit_sha: workOrder.commitSha,
        defects: passed
          ? []
          : [
              {
                id: "DEF-001",
                severity: "P1",
                category: "code_bug",
                title: "add() subtracts instead of adding",
                related_ac: ["AC-001"],
                repro_steps: ["Call add(2, 3)"],
                expected: "5",
                actual: "-1",
              },
            ],
      },
      null,
      2,
    ),
    "utf8",
  );
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);

  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", success: true, data: { role, busy: false } });
    return;
  }

  if (cmd.type === "abort") {
    emit({ id: cmd.id, type: "response", success: true });
    emit({ type: "agent_end", status: "aborted" });
    return;
  }

  if (cmd.type === "steer") {
    steeredMessages.push(cmd.message);
    emit({ id: cmd.id, type: "response", success: true });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: `Steered: ${cmd.message}` },
    });
    return;
  }

  if (cmd.type === "prompt" || cmd.type === "follow_up") {
    emit({ id: cmd.id, type: "response", success: true });
    if (typeof cmd.message === "string" && cmd.message.includes("CRASH_LEADER_NOW")) {
      setTimeout(() => process.exit(1), 20);
      return;
    }
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "tool_execution_start", toolName: "write" });

    if (mode === "purify" && cellDir) {
      const memDir = path.join(cellDir, "memory");
      if (fs.existsSync(memDir)) {
        for (const f of fs.readdirSync(memDir)) {
          if (f !== "README.md") fs.unlinkSync(path.join(memDir, f));
        }
        fs.writeFileSync(path.join(memDir, "digest.md"), "# Purified Digest\nConcise lessons.\n", "utf8");
      }
      emit({ type: "agent_end", status: "completed" });
      return;
    }

    if (workOrderPath && fs.existsSync(workOrderPath)) {
      const workOrder = JSON.parse(fs.readFileSync(workOrderPath, "utf8"));
      const isSlow = workOrder.objective.includes("ASYNC_SLOW");
      const finish = () => {
        if (role === "pm") handlePm(workOrder, cmd.type === "follow_up");
        if (role === "dev") handleDev(workOrder);
        if (role === "qa") handleQa(workOrder);
        emit({ type: "agent_end", status: "completed" });
      };
      if (isSlow) {
        emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "Working asynchronously..." },
        });
        setTimeout(finish, 350);
      } else {
        finish();
      }
      return;
    }

    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: `Leader ack (${cmd.type}): ${cmd.message}` },
    });
    emit({ type: "agent_end", status: "completed" });
  }
});
