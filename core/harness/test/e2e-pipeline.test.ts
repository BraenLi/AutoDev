import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_AUTODEV_CONFIG } from "../../contracts/src/index.ts";
import {
  evaluateContractGate,
  TaskStore,
  WorkerManager,
  WorktreeManager,
} from "../src/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PI = path.resolve(THIS_DIR, "mock-pi.mjs");

function initTempSameRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "autodev-e2e-"));
  fs.mkdirSync(path.join(repo, "product"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(repo, "PM/.pi"), { recursive: true });
  fs.mkdirSync(path.join(repo, "Dev/.pi"), { recursive: true });
  fs.mkdirSync(path.join(repo, "QA/.pi"), { recursive: true });
  fs.mkdirSync(path.join(repo, "core/harness"), { recursive: true });
  fs.writeFileSync(path.join(repo, "product/README.md"), "# Product\n", "utf8");
  fs.writeFileSync(path.join(repo, "core/harness/core.ts"), "export const v = 1;\n", "utf8");

  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "autodev@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "AutoDev"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repo });
  return repo;
}

describe("End-to-End Pi Harness R&D pipeline (PM -> Dev -> QA FAIL -> Dev Rework -> QA PASS)", () => {
  it("runs full isolated workflow with Contract Gate auto-repair and Git Worktree isolation", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const repo = initTempSameRepo();
    const config = {
      ...structuredClone(DEFAULT_AUTODEV_CONFIG),
      piCommand: MOCK_PI,
    };

    const store = new TaskStore(repo, config.runtimeDir);
    const worktrees = new WorktreeManager(repo, config.runtimeDir);
    const workers = new WorkerManager(repo, config, store, worktrees);

    const task = store.createTask({
      title: "Add calculator function",
      description: "Implement add(a,b) in product/",
      source: { channel: "feishu", chatId: "oc_123", threadId: "om_456" },
    });

    // 1. INTAKE -> DISCOVERY (PM intentionally omits task-dag.json on first turn -> auto follow_up repairs it!)
    store.transitionTask(task.taskId, "DISCOVERY", "Start requirement discovery");
    const pmRes = await workers.dispatch({
      taskId: task.taskId,
      role: "pm",
      objective: "Write PRD and AC",
      instructions: "Produce all PM artifacts",
    });
    assert.equal(pmRes.success, true);
    assert.equal(pmRes.metrics.contractRetries, 1);

    // 2. DISCOVERY -> DEVELOPMENT (Dev round 0 introduces bug in isolated git worktree)
    store.transitionTask(task.taskId, "DEVELOPMENT", "PRD approved");
    const devRes1 = await workers.dispatch({
      taskId: task.taskId,
      role: "dev",
      objective: "Implement add()",
      instructions: "Implement AC-001",
      inputArtifactPaths: pmRes.artifactPaths,
    });
    assert.equal(devRes1.success, true);
    assert.ok(devRes1.commitSha);

    // Main repo working tree stays untouched while Dev branch holds the commit!
    assert.equal(fs.existsSync(path.join(repo, "product/calc.mjs")), false);

    // 3. DEVELOPMENT -> ACCEPTANCE (QA checks out exact Dev commit SHA in isolated detached worktree -> FAIL)
    store.transitionTask(task.taskId, "ACCEPTANCE", "Dev delivered round 0");
    const qaRes1 = await workers.dispatch({
      taskId: task.taskId,
      role: "qa",
      objective: "Verify AC-001",
      instructions: "Run independent acceptance tests",
      commitSha: devRes1.commitSha,
    });
    assert.equal(qaRes1.success, true);
    assert.equal(qaRes1.verdict, "FAIL");

    // 4. ACCEPTANCE -> REWORK -> DEVELOPMENT (Dev fixes bug in resumed session)
    store.transitionTask(task.taskId, "REWORK", "QA found DEF-001 code_bug");
    store.transitionTask(task.taskId, "DEVELOPMENT", "Dispatch Dev to fix DEF-001");
    const devRes2 = await workers.dispatch({
      taskId: task.taskId,
      role: "dev",
      objective: "Fix DEF-001",
      instructions: "Fix subtraction bug",
    });
    assert.equal(devRes2.success, true);
    assert.notEqual(devRes2.commitSha, devRes1.commitSha);

    // 5. DEVELOPMENT -> ACCEPTANCE (QA verifies new SHA -> PASS)
    store.transitionTask(task.taskId, "ACCEPTANCE", "Re-verify fixed commit");
    const qaRes2 = await workers.dispatch({
      taskId: task.taskId,
      role: "qa",
      objective: "Re-verify AC-001",
      instructions: "Independent re-acceptance",
      commitSha: devRes2.commitSha,
    });
    assert.equal(qaRes2.success, true);
    assert.equal(qaRes2.verdict, "PASS");

    // 6. Complete task & inspect ledger
    store.transitionTask(task.taskId, "READY_TO_RELEASE", "QA passed");
    store.transitionTask(task.taskId, "COMPLETED", "Released");
    const finalManifest = store.getTask(task.taskId);
    assert.equal(finalManifest.state, "COMPLETED");
    assert.equal(finalManifest.reworkRound, 1);

    const ledger = store.readLedger(task.taskId);
    assert.ok(ledger.some((e) => e.type === "contract_gate_retry"));
    assert.ok(ledger.filter((e) => e.type === "worker_completed").length === 5);

    worktrees.cleanupTaskWorktrees(task.taskId);
  });

  it("blocks Dev delivery in ContractGate if commit tampers with protected control-plane files", () => {
    const repo = initTempSameRepo();
    const store = new TaskStore(repo, "runtime");
    const worktrees = new WorktreeManager(repo, "runtime");
    const task = store.createTask({ title: "Tamper test", description: "test" });

    const wt = worktrees.ensureDevWorktree(task.taskId, "main");
    fs.writeFileSync(path.join(wt.path, "core/harness/core.ts"), "// tampered!\n", "utf8");
    execFileSync("git", ["add", "core/harness/core.ts"], { cwd: wt.path });
    execFileSync("git", ["commit", "-m", "rogue edit"], { cwd: wt.path });
    const badSha = worktrees.resolveHeadSha(wt.path);

    const devDir = store.getArtifactDir(task.taskId, "dev");
    fs.writeFileSync(path.join(devDir, "design.md"), "# Design\n", "utf8");
    fs.writeFileSync(path.join(devDir, "self-test-report.md"), "ok\n", "utf8");
    fs.writeFileSync(
      path.join(devDir, "delivery-manifest.json"),
      JSON.stringify({
        task_id: task.taskId,
        branch: wt.branch,
        base_sha: wt.baseSha,
        commit_sha: badSha,
        changed_files: ["core/harness/core.ts"],
        build_command: "true",
        test_command: "true",
        ac_mapping: {},
      }),
      "utf8",
    );

    const gate = evaluateContractGate({
      taskId: task.taskId,
      role: "dev",
      pmDir: store.getArtifactDir(task.taskId, "pm"),
      devDir,
      qaDir: store.getArtifactDir(task.taskId, "qa"),
      devWorktreePath: wt.path,
      protectedControlPlanePaths: DEFAULT_AUTODEV_CONFIG.protectedControlPlanePaths,
      worktreeManager: worktrees,
    });

    assert.equal(gate.ok, false);
    assert.match(gate.errors.join("\n"), /Control-plane violation/);
    worktrees.cleanupTaskWorktrees(task.taskId);
  });
});
