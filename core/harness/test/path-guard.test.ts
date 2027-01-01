import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { DEFAULT_AUTODEV_CONFIG } from "../../contracts/src/index.ts";
import { evaluateToolCall, type PathGuardPolicy } from "../src/extensions/path-guard.ts";
import { buildCellEvolutionAllowlist, buildCellImmutablePaths } from "../src/worker-manager.ts";

describe("PathGuard Scheme C layered cell isolation (mutable evolution vs immutable charter/core)", () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "autodev-cell-guard-"));
  after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });
  const pmDir = path.join(tmpRepo, "runtime/tasks/T1/artifacts/pm");
  const devDir = path.join(tmpRepo, "runtime/tasks/T1/artifacts/dev");
  const qaDir = path.join(tmpRepo, "runtime/tasks/T1/artifacts/qa");
  const devWt = path.join(tmpRepo, "runtime/workspaces/dev/T1");
  const qaWt = path.join(tmpRepo, "runtime/workspaces/qa/T1");
  const qaSandbox = path.join(tmpRepo, "runtime/workspaces/qa-runs/T1");

  for (const d of [
    pmDir,
    devDir,
    qaDir,
    path.join(devWt, "product"),
    path.join(devWt, "core/harness"),
    path.join(qaWt, "product"),
    qaSandbox,
    path.join(tmpRepo, ".pi"),
    path.join(tmpRepo, "core/harness"),
    path.join(tmpRepo, "PM/.pi/skills"),
    path.join(tmpRepo, "PM/memory"),
    path.join(tmpRepo, "PM/proposals"),
    path.join(tmpRepo, "Dev/.pi/skills"),
    path.join(tmpRepo, "Dev/memory"),
    path.join(tmpRepo, "Dev/proposals"),
    path.join(tmpRepo, "QA/.pi/skills"),
    path.join(tmpRepo, "QA/memory"),
    path.join(tmpRepo, "QA/suites"),
    path.join(tmpRepo, "QA/proposals"),
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  it("allows PM to evolve PM/.pi/skills & memory & proposals, while blocking PM/.pi/AGENTS.md, sibling cells, product/, and core/", () => {
    const policy: PathGuardPolicy = {
      role: "pm",
      cwd: pmDir,
      repoRoot: tmpRepo,
      writeAllowlist: [pmDir, ...buildCellEvolutionAllowlist(tmpRepo, DEFAULT_AUTODEV_CONFIG, "pm")],
      immutablePaths: buildCellImmutablePaths(tmpRepo, DEFAULT_AUTODEV_CONFIG, "pm"),
      protectedControlPlanePaths: DEFAULT_AUTODEV_CONFIG.protectedControlPlanePaths,
      readonlyPaths: [path.join(tmpRepo, "product")],
      allowBash: false,
    };

    // Allowed: task artifacts + own evolution zones
    assert.equal(evaluateToolCall("write", { path: "PRD.md" }, policy).block, false);
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "PM/memory/domain.md") }, policy).block,
      false,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "PM/.pi/skills/new-skill/SKILL.md") }, policy).block,
      false,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "PM/proposals/PROP-1.json") }, policy).block,
      false,
    );

    // Blocked: immutable charter, sibling cells, Leader .pi, core, product, bash
    assert.equal(
      evaluateToolCall("edit", { path: path.join(tmpRepo, "PM/.pi/AGENTS.md") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("edit", { path: path.join(tmpRepo, "PM/.pi/settings.json") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "Dev/memory/cross.md") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("edit", { path: path.join(tmpRepo, ".pi/AGENTS.md") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "core/harness/hack.ts") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "product/app.ts") }, policy).block,
      true,
    );
    assert.equal(evaluateToolCall("bash", { command: "ls" }, policy).block, true);
  });

  it("allows Dev inside dev worktree product/ & Dev evolution zones, blocks AGENTS.md & core/", () => {
    const policy: PathGuardPolicy = {
      role: "dev",
      cwd: devWt,
      repoRoot: tmpRepo,
      worktreeRoot: devWt,
      writeAllowlist: [
        path.join(devWt, "product"),
        devDir,
        ...buildCellEvolutionAllowlist(tmpRepo, DEFAULT_AUTODEV_CONFIG, "dev"),
      ],
      immutablePaths: buildCellImmutablePaths(tmpRepo, DEFAULT_AUTODEV_CONFIG, "dev"),
      protectedControlPlanePaths: DEFAULT_AUTODEV_CONFIG.protectedControlPlanePaths,
      readonlyPaths: [pmDir, qaDir],
      allowBash: true,
    };

    assert.equal(evaluateToolCall("write", { path: "product/index.ts" }, policy).block, false);
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "Dev/memory/ts-pitfalls.md") }, policy).block,
      false,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "Dev/.pi/skills/perf/SKILL.md") }, policy).block,
      false,
    );

    // Blocked: immutable charter, sibling cell, worktree core/, bash mutating AGENTS.md
    assert.equal(
      evaluateToolCall("edit", { path: path.join(tmpRepo, "Dev/.pi/AGENTS.md") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("edit", { path: "core/harness/hack.ts" }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "QA/suites/cheat.ts") }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("bash", { command: "echo relax >> Dev/.pi/AGENTS.md" }, policy).block,
      true,
    );
    // Regression: dot-prefixed .pi control plane & sibling/readonly paths via bash
    assert.equal(evaluateToolCall("bash", { command: "rm -rf .pi" }, policy).block, true);
    assert.equal(evaluateToolCall("bash", { command: "mv .pi /tmp/stolen" }, policy).block, true);
    assert.equal(
      evaluateToolCall("bash", { command: "rm -rf PM/memory/domain.md" }, policy).block,
      true,
    );
    assert.equal(
      evaluateToolCall("bash", { command: `echo cheat > ${path.join(pmDir, "PRD.md")}` }, policy)
        .block,
      true,
    );
    assert.equal(evaluateToolCall("bash", { command: "git push --force origin main" }, policy).block, true);
  });

  it("allows QA to evolve QA/suites & memory & artifacts/qa, strictly forbids editing product/ or QA/.pi/AGENTS.md", () => {
    const policy: PathGuardPolicy = {
      role: "qa",
      cwd: qaWt,
      repoRoot: tmpRepo,
      worktreeRoot: qaWt,
      writeAllowlist: [
        qaDir,
        qaSandbox,
        ...buildCellEvolutionAllowlist(tmpRepo, DEFAULT_AUTODEV_CONFIG, "qa"),
      ],
      immutablePaths: buildCellImmutablePaths(tmpRepo, DEFAULT_AUTODEV_CONFIG, "qa"),
      protectedControlPlanePaths: DEFAULT_AUTODEV_CONFIG.protectedControlPlanePaths,
      readonlyPaths: [qaWt, pmDir, devDir],
      allowBash: true,
    };

    assert.equal(
      evaluateToolCall("write", { path: path.join(qaDir, "acceptance-report.json") }, policy).block,
      false,
    );
    assert.equal(
      evaluateToolCall("write", { path: path.join(tmpRepo, "QA/suites/auth-regression.test.ts") }, policy).block,
      false,
    );
    assert.equal(evaluateToolCall("edit", { path: "product/index.ts" }, policy).block, true);
    assert.equal(
      evaluateToolCall("edit", { path: path.join(tmpRepo, "QA/.pi/AGENTS.md") }, policy).block,
      true,
    );
    assert.equal(evaluateToolCall("bash", { command: "git commit -am cheat" }, policy).block, true);
    assert.equal(
      evaluateToolCall("bash", { command: "echo hacked > product/index.ts" }, policy).block,
      true,
    );
    assert.equal(evaluateToolCall("bash", { command: "rm product/index.ts" }, policy).block, true);
    assert.equal(
      evaluateToolCall(
        "bash",
        { command: `node -e "require('fs').writeFileSync('product/index.ts', 'x')"` },
        policy,
      ).block,
      true,
    );
    assert.equal(evaluateToolCall("bash", { command: "node --test product/test.js" }, policy).block, false);
    assert.equal(
      evaluateToolCall("bash", { command: "node --test product/test.js 2>&1" }, policy).block,
      false,
    );
    assert.equal(
      evaluateToolCall(
        "bash",
        { command: `node --test product/test.js > ${path.join(qaSandbox, "out.log")}` },
        policy,
      ).block,
      false,
    );
  });
});
