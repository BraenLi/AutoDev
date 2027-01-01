import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  validateAcceptanceCriteria,
  validateAcceptanceReport,
  validateDefectList,
  validateDeliveryManifest,
  validateTaskDag,
} from "../src/index.ts";

describe("packages/contracts artifact validators", () => {
  it("validates acceptance-criteria.json and rejects duplicate AC IDs", () => {
    const valid = validateAcceptanceCriteria({
      task_id: "TASK-1",
      version: "1.0",
      criteria: [
        {
          id: "AC-001",
          description: "Add two numbers",
          verification_type: "unit",
          expected_behavior: "add(1, 2) === 3",
          priority: "must",
        },
      ],
    });
    assert.equal(valid.ok, true);

    const dup = validateAcceptanceCriteria({
      task_id: "TASK-1",
      version: "1.0",
      criteria: [
        {
          id: "AC-001",
          description: "A",
          verification_type: "unit",
          expected_behavior: "x",
          priority: "must",
        },
        {
          id: "AC-001",
          description: "B",
          verification_type: "unit",
          expected_behavior: "y",
          priority: "should",
        },
      ],
    });
    assert.equal(dup.ok, false);
    assert.match(dup.errors.join("\n"), /Duplicate criterion id/);
  });

  it("validates task-dag.json and delivery-manifest.json", () => {
    assert.equal(
      validateTaskDag({
        task_id: "TASK-1",
        nodes: [{ id: "N1", title: "Core", depends_on: [], ac_ids: ["AC-001"] }],
      }).ok,
      true,
    );

    const badCommit = validateDeliveryManifest({
      task_id: "TASK-1",
      branch: "autodev/TASK-1",
      base_sha: "abc1234",
      commit_sha: "not-a-hash!",
      changed_files: ["product/index.ts"],
      build_command: "npm run build",
      test_command: "npm test",
      ac_mapping: { "AC-001": ["product/index.ts"] },
    });
    assert.equal(badCommit.ok, false);
  });

  it("enforces complete AC coverage in acceptance-report.json", () => {
    const missingAc = validateAcceptanceReport(
      {
        task_id: "TASK-1",
        tested_commit_sha: "abcdef1234567",
        verdict: "PASS",
        summary: "ok",
        ac_results: [{ ac_id: "AC-001", status: "passed", evidence: "test log" }],
        quality_metrics: {
          tests_total: 1,
          tests_passed: 1,
          tests_failed: 0,
          build_passed: true,
          security_issues: 0,
        },
      },
      ["AC-001", "AC-002"],
    );
    assert.equal(missingAc.ok, false);
    assert.match(missingAc.errors.join("\n"), /Missing AC verification result for AC-002/);
  });

  it("validates defects.json", () => {
    const ok = validateDefectList({
      task_id: "TASK-1",
      tested_commit_sha: "abcdef1",
      defects: [
        {
          id: "DEF-001",
          severity: "P1",
          category: "code_bug",
          title: "Negative numbers fail",
          related_ac: ["AC-001"],
          repro_steps: ["Call add(-1, -2)"],
          expected: "-3",
          actual: "0",
        },
      ],
    });
    assert.equal(ok.ok, true);
  });

  it("enforces task_id consistency, valid commit SHA format, and PASS quality criteria", () => {
    const mismatch = validateAcceptanceCriteria(
      {
        task_id: "TASK-OTHER",
        version: "1.0",
        criteria: [
          {
            id: "AC-001",
            description: "desc",
            verification_type: "unit",
            expected_behavior: "ok",
            priority: "must",
          },
        ],
      },
      "TASK-1",
    );
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.errors.join("\n"), /does not match expected task/);

    const shortShaPassFail = validateAcceptanceReport(
      {
        task_id: "TASK-1",
        tested_commit_sha: "a",
        verdict: "PASS",
        summary: "suspiciously passing",
        ac_results: [{ ac_id: "AC-001", status: "failed", evidence: "failed test" }],
        quality_metrics: {
          tests_total: 1,
          tests_passed: 0,
          tests_failed: 1,
          build_passed: false,
          security_issues: 0,
        },
      },
      ["AC-001"],
      { expectedTaskId: "TASK-1", mustAcIds: ["AC-001"] },
    );
    assert.equal(shortShaPassFail.ok, false);
    const errText = shortShaPassFail.errors.join("\n");
    assert.match(errText, /tested_commit_sha must be a valid git commit hash/);
    assert.match(errText, /build_passed is not true/);
    assert.match(errText, /tests_failed is 1/);
    assert.match(errText, /MUST criterion AC-001/);
  });
});
