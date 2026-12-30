import fs from "node:fs";
import path from "node:path";
import {
  validateAcceptanceCriteria,
  validateAcceptanceReport,
  validateDefectList,
  validateDeliveryManifest,
  validateTaskDag,
  type AcceptanceCriteriaFile,
  type AcceptanceReport,
  type DeliveryManifest,
  type WorkerRole,
} from "../../contracts/src/index.ts";
import type { WorktreeManager } from "./worktree-manager.ts";

export interface ContractGateContext {
  taskId: string;
  role: WorkerRole;
  pmDir: string;
  devDir: string;
  qaDir: string;
  devWorktreePath?: string;
  expectedCommitSha?: string;
  productRoot?: string;
  protectedControlPlanePaths: string[];
  worktreeManager?: WorktreeManager;
}

export interface ContractGateResult {
  ok: boolean;
  errors: string[];
  artifactPaths: string[];
  summary: string;
  commitSha?: string;
  verdict?: AcceptanceReport["verdict"];
}

function readJsonFile(filePath: string): { ok: true; data: unknown } | { ok: false; error: string } {
  if (!fs.existsSync(filePath)) {
    return { ok: false, error: `Missing required file: ${path.basename(filePath)}` };
  }
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in ${path.basename(filePath)}: ${(err as Error).message}` };
  }
}

function requireNonEmptyMarkdown(filePath: string, errors: string[], found: string[]): void {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing required file: ${path.basename(filePath)}`);
    return;
  }
  const content = fs.readFileSync(filePath, "utf8").trim();
  if (content.length === 0) {
    errors.push(`Required file is empty: ${path.basename(filePath)}`);
    return;
  }
  found.push(filePath);
}

export function evaluateContractGate(ctx: ContractGateContext): ContractGateResult {
  if (ctx.role === "pm") return validatePmArtifacts(ctx);
  if (ctx.role === "dev") return validateDevArtifacts(ctx);
  return validateQaArtifacts(ctx);
}

function validatePmArtifacts(ctx: ContractGateContext): ContractGateResult {
  const errors: string[] = [];
  const artifactPaths: string[] = [];

  requireNonEmptyMarkdown(path.join(ctx.pmDir, "PRD.md"), errors, artifactPaths);
  const openQuestionsPath = path.join(ctx.pmDir, "open-questions.md");
  if (!fs.existsSync(openQuestionsPath)) {
    errors.push("Missing required file: open-questions.md");
  } else {
    artifactPaths.push(openQuestionsPath);
  }

  const acPath = path.join(ctx.pmDir, "acceptance-criteria.json");
  const acRaw = readJsonFile(acPath);
  let acCount = 0;
  if (!acRaw.ok) {
    errors.push(acRaw.error);
  } else {
    const res = validateAcceptanceCriteria(acRaw.data);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `acceptance-criteria.json: ${e}`));
    } else {
      acCount = res.data!.criteria.length;
      artifactPaths.push(acPath);
    }
  }

  const dagPath = path.join(ctx.pmDir, "task-dag.json");
  const dagRaw = readJsonFile(dagPath);
  if (!dagRaw.ok) {
    errors.push(dagRaw.error);
  } else {
    const res = validateTaskDag(dagRaw.data);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `task-dag.json: ${e}`));
    } else {
      artifactPaths.push(dagPath);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    artifactPaths,
    summary:
      errors.length === 0
        ? `PM contract passed: PRD.md + ${acCount} acceptance criteria + task-dag.json ready.`
        : `PM contract failed with ${errors.length} issue(s).`,
  };
}

function validateDevArtifacts(ctx: ContractGateContext): ContractGateResult {
  const errors: string[] = [];
  const artifactPaths: string[] = [];

  requireNonEmptyMarkdown(path.join(ctx.devDir, "design.md"), errors, artifactPaths);
  requireNonEmptyMarkdown(path.join(ctx.devDir, "self-test-report.md"), errors, artifactPaths);

  const manifestPath = path.join(ctx.devDir, "delivery-manifest.json");
  const manifestRaw = readJsonFile(manifestPath);
  let manifest: DeliveryManifest | undefined;

  if (!manifestRaw.ok) {
    errors.push(manifestRaw.error);
  } else {
    const res = validateDeliveryManifest(manifestRaw.data);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `delivery-manifest.json: ${e}`));
    } else {
      manifest = res.data;
      artifactPaths.push(manifestPath);
    }
  }

  if (manifest && ctx.worktreeManager) {
    if (!ctx.worktreeManager.commitExists(manifest.commit_sha)) {
      errors.push(`delivery-manifest.json commit_sha does not exist in git: ${manifest.commit_sha}`);
    } else {
      const diffFiles = ctx.worktreeManager.getChangedFilesBetween(
        manifest.base_sha,
        manifest.commit_sha,
      );
      const productPrefix = (ctx.productRoot ?? "product").replace(/\/+$/, "");
      for (const file of diffFiles) {
        const normalized = file.replace(/\\/g, "/");
        for (const protectedPath of ctx.protectedControlPlanePaths) {
          const prefix = protectedPath.replace(/\/+$/, "");
          if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
            errors.push(
              `Control-plane violation: Dev commit modified protected path "${normalized}"`,
            );
          }
        }
        if (normalized !== productPrefix && !normalized.startsWith(`${productPrefix}/`)) {
          errors.push(
            `Scope violation: Dev business branch commit modified "${normalized}" outside "${productPrefix}/"`,
          );
        }
      }
    }

    if (ctx.devWorktreePath && fs.existsSync(ctx.devWorktreePath)) {
      const cleanStatus = ctx.worktreeManager.isWorktreeClean(ctx.devWorktreePath);
      if (!cleanStatus.clean) {
        errors.push(
          `Dev worktree has uncommitted changes: ${cleanStatus.dirtyFiles.slice(0, 5).join(", ")}`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    artifactPaths,
    commitSha: manifest?.commit_sha,
    summary:
      errors.length === 0
        ? `Dev contract passed: commit ${manifest!.commit_sha.slice(0, 10)} (${manifest!.changed_files.length} changed file(s)).`
        : `Dev contract failed with ${errors.length} issue(s).`,
  };
}

function validateQaArtifacts(ctx: ContractGateContext): ContractGateResult {
  const errors: string[] = [];
  const artifactPaths: string[] = [];

  requireNonEmptyMarkdown(path.join(ctx.qaDir, "test-plan.md"), errors, artifactPaths);

  let expectedAcIds: string[] | undefined;
  const pmAcPath = path.join(ctx.pmDir, "acceptance-criteria.json");
  if (fs.existsSync(pmAcPath)) {
    try {
      const acFile = JSON.parse(fs.readFileSync(pmAcPath, "utf8")) as AcceptanceCriteriaFile;
      if (Array.isArray(acFile.criteria)) {
        expectedAcIds = acFile.criteria.map((c) => c.id);
      }
    } catch {
      // ignore
    }
  }

  const reportPath = path.join(ctx.qaDir, "acceptance-report.json");
  const reportRaw = readJsonFile(reportPath);
  let report: AcceptanceReport | undefined;

  if (!reportRaw.ok) {
    errors.push(reportRaw.error);
  } else {
    const res = validateAcceptanceReport(reportRaw.data, expectedAcIds);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `acceptance-report.json: ${e}`));
    } else {
      report = res.data;
      artifactPaths.push(reportPath);
      if (
        ctx.expectedCommitSha &&
        !report!.tested_commit_sha.startsWith(ctx.expectedCommitSha.slice(0, 7)) &&
        !ctx.expectedCommitSha.startsWith(report!.tested_commit_sha.slice(0, 7))
      ) {
        errors.push(
          `acceptance-report.json tested_commit_sha (${report!.tested_commit_sha}) does not match delivered commit (${ctx.expectedCommitSha})`,
        );
      }
    }
  }

  const defectsPath = path.join(ctx.qaDir, "defects.json");
  const defectsRaw = readJsonFile(defectsPath);
  let defectCount = 0;
  if (!defectsRaw.ok) {
    errors.push(defectsRaw.error);
  } else {
    const res = validateDefectList(defectsRaw.data);
    if (!res.ok) {
      errors.push(...res.errors.map((e) => `defects.json: ${e}`));
    } else {
      defectCount = res.data!.defects.length;
      artifactPaths.push(defectsPath);
      if (report?.verdict === "FAIL" && defectCount === 0) {
        errors.push("QA verdict is FAIL but defects.json contains 0 defects");
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    artifactPaths,
    commitSha: report?.tested_commit_sha,
    verdict: report?.verdict,
    summary:
      errors.length === 0
        ? `QA contract passed: verdict=${report!.verdict}, defects=${defectCount}, commit=${report!.tested_commit_sha.slice(0, 10)}.`
        : `QA contract failed with ${errors.length} issue(s).`,
  };
}
