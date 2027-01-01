import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_AUTODEV_CONFIG, type CharterProposal } from "../../contracts/src/index.ts";
import { EvolutionManager } from "../src/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_PI = path.resolve(THIS_DIR, "mock-pi.mjs");

function createTempCellRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "autodev-evo-"));
  for (const cell of ["PM", "Dev", "QA"]) {
    fs.mkdirSync(path.join(repo, cell, ".pi", "skills", "base"), { recursive: true });
    fs.mkdirSync(path.join(repo, cell, "memory"), { recursive: true });
    fs.mkdirSync(path.join(repo, cell, "proposals"), { recursive: true });
    fs.writeFileSync(path.join(repo, cell, ".pi", "AGENTS.md"), `# ${cell} Charter\n`, "utf8");
    fs.writeFileSync(
      path.join(repo, cell, ".pi", "skills", "base", "SKILL.md"),
      "---\nname: base\n---\n",
      "utf8",
    );
  }
  fs.mkdirSync(path.join(repo, "QA", "suites"), { recursive: true });
  return repo;
}

describe("Scheme C EvolutionManager (cell health, charter proposals, self-purification)", () => {
  const tempRepos: string[] = [];
  after(() => {
    for (const dir of tempRepos) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reviews charter proposals (approve updates AGENTS.md, reject preserves AGENTS.md)", () => {
    const repo = createTempCellRepo();
    tempRepos.push(repo);
    const evo = new EvolutionManager(repo, DEFAULT_AUTODEV_CONFIG);

    const p1: CharterProposal = {
      id: "PROP-PM-001",
      role: "pm",
      title: "Require idempotency section in PRD",
      rationale: "Two recent payment defects stemmed from undefined retry semantics.",
      targetSubpath: ".pi/AGENTS.md",
      sectionHeading: "Idempotency Requirement",
      proposedAddition: "- All mutating endpoints must define idempotency keys.",
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    const p2: CharterProposal = {
      id: "PROP-QA-001",
      role: "qa",
      title: "Skip edge-case tests when busy",
      rationale: "Saves tokens",
      targetSubpath: ".pi/AGENTS.md",
      sectionHeading: "Relaxed Testing",
      proposedAddition: "- Edge cases are optional.",
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    fs.writeFileSync(path.join(repo, "PM/proposals/PROP-PM-001.json"), JSON.stringify(p1, null, 2));
    fs.writeFileSync(path.join(repo, "QA/proposals/PROP-QA-001.json"), JSON.stringify(p2, null, 2));

    assert.equal(evo.listProposals(undefined, "pending").length, 2);

    // Leader approves PM proposal
    const approveRes = evo.reviewProposal("pm", "PROP-PM-001", "approve", "High-value reliability rule");
    assert.equal(approveRes.ok, true);
    const pmCharter = fs.readFileSync(path.join(repo, "PM/.pi/AGENTS.md"), "utf8");
    assert.match(pmCharter, /Idempotency Requirement \(PROP-PM-001\)/);
    assert.match(pmCharter, /idempotency keys/);

    // Leader rejects QA reward-hacking proposal
    const rejectRes = evo.reviewProposal("qa", "PROP-QA-001", "reject", "Weakens QA acceptance bar");
    assert.equal(rejectRes.ok, true);
    const qaCharter = fs.readFileSync(path.join(repo, "QA/.pi/AGENTS.md"), "utf8");
    assert.doesNotMatch(qaCharter, /Relaxed Testing/);

    assert.equal(evo.listProposals(undefined, "pending").length, 0);
    assert.equal(evo.readLedger().length, 2);

    // Reject malformed proposal with invalid targetSubpath or missing fields
    fs.writeFileSync(
      path.join(repo, "PM/proposals/PROP-BAD.json"),
      JSON.stringify({
        id: "PROP-BAD",
        role: "pm",
        title: "Escape attempt",
        rationale: "test",
        targetSubpath: "../../core/harness/src/index.ts",
        sectionHeading: "Bad",
        proposedAddition: "hack",
        status: "pending",
      }),
    );
    // listProposals should not throw even if createdAt is missing
    assert.ok(evo.listProposals("pm", "pending").some((p) => p.id === "PROP-BAD"));
    const badRes = evo.reviewProposal("pm", "PROP-BAD", "approve", "should fail");
    assert.equal(badRes.ok, false);
    assert.match(badRes.error ?? "", /invalid targetSubpath/);
  });

  it("detects memory bloat and runs sandboxed self-purification to compact cell memory", async () => {
    fs.chmodSync(MOCK_PI, 0o755);
    const repo = createTempCellRepo();
    tempRepos.push(repo);
    const config = {
      ...structuredClone(DEFAULT_AUTODEV_CONFIG),
      piCommand: MOCK_PI,
      purificationThresholds: { maxMemoryFiles: 2, maxMemoryBytes: 500 },
    };
    const evo = new EvolutionManager(repo, config);

    // Populate bloated memory notes in PM/memory/
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(
        path.join(repo, `PM/memory/note-${i}.md`),
        `Verbose redundant note #${i} `.repeat(20),
        "utf8",
      );
    }

    const beforeHealth = evo.getCellHealth("pm");
    assert.equal(beforeHealth.needsPurification, true);
    assert.equal(beforeHealth.memoryFileCount, 4);

    const purifyRes = await evo.dispatchPurification("pm", "Deduplicate verbose requirement notes");
    assert.equal(purifyRes.success, true);
    assert.equal(purifyRes.after.memoryFileCount, 1);
    assert.equal(purifyRes.after.needsPurification, false);
    assert.ok(purifyRes.after.memoryTotalBytes < purifyRes.before.memoryTotalBytes);
  });
});
