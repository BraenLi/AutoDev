export interface ValidationResult<T> {
  ok: boolean;
  data?: T;
  errors: string[];
}

export interface AcceptanceCriterion {
  id: string;
  description: string;
  verification_type: "unit" | "integration" | "e2e" | "manual" | "security";
  expected_behavior: string;
  priority: "must" | "should" | "could";
}

export interface AcceptanceCriteriaFile {
  task_id: string;
  version: string;
  criteria: AcceptanceCriterion[];
}

export interface TaskDagNode {
  id: string;
  title: string;
  depends_on: string[];
  ac_ids: string[];
}

export interface TaskDagFile {
  task_id: string;
  nodes: TaskDagNode[];
}

export interface DeliveryManifest {
  task_id: string;
  branch: string;
  base_sha: string;
  commit_sha: string;
  changed_files: string[];
  build_command: string;
  test_command: string;
  ac_mapping: Record<string, string[]>;
  known_limitations?: string[];
}

export type AcceptanceVerdict = "PASS" | "CONDITIONAL_PASS" | "FAIL";

export interface AcCheckResult {
  ac_id: string;
  status: "passed" | "failed" | "blocked";
  evidence: string;
  notes?: string;
}

export interface AcceptanceReport {
  task_id: string;
  tested_commit_sha: string;
  verdict: AcceptanceVerdict;
  summary: string;
  ac_results: AcCheckResult[];
  quality_metrics: {
    tests_total: number;
    tests_passed: number;
    tests_failed: number;
    build_passed: boolean;
    security_issues: number;
  };
}

export type DefectSeverity = "P0" | "P1" | "P2" | "P3";
export type DefectCategory = "code_bug" | "spec_gap" | "env_issue" | "security";

export interface DefectTicket {
  id: string;
  severity: DefectSeverity;
  category: DefectCategory;
  title: string;
  related_ac: string[];
  repro_steps: string[];
  expected: string;
  actual: string;
  evidence_ref?: string;
}

export interface DefectListFile {
  task_id: string;
  tested_commit_sha: string;
  defects: DefectTicket[];
}

const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateAcceptanceCriteria(
  input: unknown,
  expectedTaskId?: string,
): ValidationResult<AcceptanceCriteriaFile> {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { ok: false, errors: ["Root value must be a JSON object"] };
  }
  if (!isNonEmptyString(input.task_id)) {
    errors.push("task_id must be a non-empty string");
  } else if (expectedTaskId && input.task_id !== expectedTaskId) {
    errors.push(`task_id (${input.task_id}) does not match expected task (${expectedTaskId})`);
  }
  if (!isNonEmptyString(input.version)) errors.push("version must be a non-empty string");
  if (!Array.isArray(input.criteria) || input.criteria.length === 0) {
    errors.push("criteria must be a non-empty array");
  } else {
    const validTypes = new Set(["unit", "integration", "e2e", "manual", "security"]);
    const validPriorities = new Set(["must", "should", "could"]);
    const seenIds = new Set<string>();
    input.criteria.forEach((item, idx) => {
      if (!isObject(item)) {
        errors.push(`criteria[${idx}] must be an object`);
        return;
      }
      if (!isNonEmptyString(item.id)) {
        errors.push(`criteria[${idx}].id must be a non-empty string`);
      } else if (seenIds.has(item.id)) {
        errors.push(`Duplicate criterion id: ${item.id}`);
      } else {
        seenIds.add(item.id);
      }
      if (!isNonEmptyString(item.description)) {
        errors.push(`criteria[${idx}].description must be a non-empty string`);
      }
      if (!validTypes.has(String(item.verification_type))) {
        errors.push(`criteria[${idx}].verification_type is invalid`);
      }
      if (!isNonEmptyString(item.expected_behavior)) {
        errors.push(`criteria[${idx}].expected_behavior must be a non-empty string`);
      }
      if (!validPriorities.has(String(item.priority))) {
        errors.push(`criteria[${idx}].priority must be must|should|could`);
      }
    });
  }
  return errors.length === 0
    ? { ok: true, data: input as unknown as AcceptanceCriteriaFile, errors: [] }
    : { ok: false, errors };
}

export function validateTaskDag(
  input: unknown,
  expectedTaskId?: string,
): ValidationResult<TaskDagFile> {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { ok: false, errors: ["Root value must be a JSON object"] };
  }
  if (!isNonEmptyString(input.task_id)) {
    errors.push("task_id must be a non-empty string");
  } else if (expectedTaskId && input.task_id !== expectedTaskId) {
    errors.push(`task_id (${input.task_id}) does not match expected task (${expectedTaskId})`);
  }
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
    errors.push("nodes must be a non-empty array");
  } else {
    input.nodes.forEach((node, idx) => {
      if (!isObject(node)) {
        errors.push(`nodes[${idx}] must be an object`);
        return;
      }
      if (!isNonEmptyString(node.id)) errors.push(`nodes[${idx}].id must be non-empty`);
      if (!isNonEmptyString(node.title)) errors.push(`nodes[${idx}].title must be non-empty`);
      if (!Array.isArray(node.depends_on)) errors.push(`nodes[${idx}].depends_on must be an array`);
      if (!Array.isArray(node.ac_ids)) errors.push(`nodes[${idx}].ac_ids must be an array`);
    });
  }
  return errors.length === 0
    ? { ok: true, data: input as unknown as TaskDagFile, errors: [] }
    : { ok: false, errors };
}

export function validateDeliveryManifest(
  input: unknown,
  expectedTaskId?: string,
): ValidationResult<DeliveryManifest> {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { ok: false, errors: ["Root value must be a JSON object"] };
  }
  if (!isNonEmptyString(input.task_id)) {
    errors.push("task_id must be a non-empty string");
  } else if (expectedTaskId && input.task_id !== expectedTaskId) {
    errors.push(`task_id (${input.task_id}) does not match expected task (${expectedTaskId})`);
  }
  if (!isNonEmptyString(input.branch)) errors.push("branch must be a non-empty string");
  if (!isNonEmptyString(input.base_sha) || !GIT_SHA_RE.test(input.base_sha)) {
    errors.push("base_sha must be a valid git commit hash (7-40 hex chars)");
  }
  if (!isNonEmptyString(input.commit_sha) || !GIT_SHA_RE.test(input.commit_sha)) {
    errors.push("commit_sha must be a valid git commit hash (7-40 hex chars)");
  }
  if (!Array.isArray(input.changed_files) || input.changed_files.length === 0) {
    errors.push("changed_files must be a non-empty array");
  }
  if (!isNonEmptyString(input.build_command)) errors.push("build_command must be non-empty");
  if (!isNonEmptyString(input.test_command)) errors.push("test_command must be non-empty");
  if (!isObject(input.ac_mapping)) errors.push("ac_mapping must be an object mapping AC IDs to files");
  return errors.length === 0
    ? { ok: true, data: input as unknown as DeliveryManifest, errors: [] }
    : { ok: false, errors };
}

export interface ValidateAcceptanceReportOptions {
  expectedTaskId?: string;
  mustAcIds?: string[];
}

export function validateAcceptanceReport(
  input: unknown,
  expectedAcIds?: string[],
  options?: ValidateAcceptanceReportOptions,
): ValidationResult<AcceptanceReport> {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { ok: false, errors: ["Root value must be a JSON object"] };
  }
  if (!isNonEmptyString(input.task_id)) {
    errors.push("task_id must be a non-empty string");
  } else if (options?.expectedTaskId && input.task_id !== options.expectedTaskId) {
    errors.push(
      `task_id (${input.task_id}) does not match expected task (${options.expectedTaskId})`,
    );
  }
  if (!isNonEmptyString(input.tested_commit_sha) || !GIT_SHA_RE.test(input.tested_commit_sha)) {
    errors.push("tested_commit_sha must be a valid git commit hash (7-40 hex chars)");
  }
  const validVerdicts = new Set(["PASS", "CONDITIONAL_PASS", "FAIL"]);
  if (!validVerdicts.has(String(input.verdict))) {
    errors.push("verdict must be PASS|CONDITIONAL_PASS|FAIL");
  }
  if (!isNonEmptyString(input.summary)) errors.push("summary must be a non-empty string");
  const statusByAcId = new Map<string, string>();
  if (!Array.isArray(input.ac_results) || input.ac_results.length === 0) {
    errors.push("ac_results must be a non-empty array");
  } else {
    const validStatuses = new Set(["passed", "failed", "blocked"]);
    const checkedIds = new Set<string>();
    input.ac_results.forEach((item, idx) => {
      if (!isObject(item)) {
        errors.push(`ac_results[${idx}] must be an object`);
        return;
      }
      if (!isNonEmptyString(item.ac_id)) {
        errors.push(`ac_results[${idx}].ac_id must be non-empty`);
      } else {
        checkedIds.add(item.ac_id);
        statusByAcId.set(item.ac_id, String(item.status));
      }
      if (!validStatuses.has(String(item.status))) {
        errors.push(`ac_results[${idx}].status must be passed|failed|blocked`);
      }
      if (!isNonEmptyString(item.evidence)) {
        errors.push(`ac_results[${idx}].evidence must be non-empty`);
      }
    });
    if (expectedAcIds) {
      for (const requiredId of expectedAcIds) {
        if (!checkedIds.has(requiredId)) {
          errors.push(`Missing AC verification result for ${requiredId}`);
        }
      }
    }
  }
  if (!isObject(input.quality_metrics)) {
    errors.push("quality_metrics must be an object");
  } else {
    const qm = input.quality_metrics;
    for (const numField of ["tests_total", "tests_passed", "tests_failed", "security_issues"]) {
      if (typeof qm[numField] !== "number") {
        errors.push(`quality_metrics.${numField} must be a number`);
      }
    }
    if (typeof qm.build_passed !== "boolean") {
      errors.push("quality_metrics.build_passed must be a boolean");
    }

    if (input.verdict === "PASS") {
      if (qm.build_passed !== true) {
        errors.push("verdict is PASS but quality_metrics.build_passed is not true");
      }
      if (typeof qm.tests_failed === "number" && qm.tests_failed > 0) {
        errors.push(`verdict is PASS but quality_metrics.tests_failed is ${qm.tests_failed}`);
      }
      if (options?.mustAcIds && options.mustAcIds.length > 0) {
        for (const mustId of options.mustAcIds) {
          const st = statusByAcId.get(mustId);
          if (st !== "passed") {
            errors.push(`verdict is PASS but MUST criterion ${mustId} has status "${st ?? "missing"}"`);
          }
        }
      } else {
        for (const [acId, st] of statusByAcId.entries()) {
          if (st === "failed") {
            errors.push(`verdict is PASS but criterion ${acId} has status "failed"`);
          }
        }
      }
    }
  }
  return errors.length === 0
    ? { ok: true, data: input as unknown as AcceptanceReport, errors: [] }
    : { ok: false, errors };
}

export function validateDefectList(
  input: unknown,
  expectedTaskId?: string,
): ValidationResult<DefectListFile> {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { ok: false, errors: ["Root value must be a JSON object"] };
  }
  if (!isNonEmptyString(input.task_id)) {
    errors.push("task_id must be a non-empty string");
  } else if (expectedTaskId && input.task_id !== expectedTaskId) {
    errors.push(`task_id (${input.task_id}) does not match expected task (${expectedTaskId})`);
  }
  if (!isNonEmptyString(input.tested_commit_sha) || !GIT_SHA_RE.test(input.tested_commit_sha)) {
    errors.push("tested_commit_sha must be a valid git commit hash (7-40 hex chars)");
  }
  if (!Array.isArray(input.defects)) {
    errors.push("defects must be an array");
  } else {
    const validSev = new Set(["P0", "P1", "P2", "P3"]);
    const validCat = new Set(["code_bug", "spec_gap", "env_issue", "security"]);
    input.defects.forEach((def, idx) => {
      if (!isObject(def)) {
        errors.push(`defects[${idx}] must be an object`);
        return;
      }
      if (!isNonEmptyString(def.id)) errors.push(`defects[${idx}].id must be non-empty`);
      if (!validSev.has(String(def.severity))) errors.push(`defects[${idx}].severity invalid`);
      if (!validCat.has(String(def.category))) errors.push(`defects[${idx}].category invalid`);
      if (!isNonEmptyString(def.title)) errors.push(`defects[${idx}].title must be non-empty`);
      if (!Array.isArray(def.related_ac)) errors.push(`defects[${idx}].related_ac must be an array`);
      if (!Array.isArray(def.repro_steps) || def.repro_steps.length === 0) {
        errors.push(`defects[${idx}].repro_steps must be a non-empty array`);
      }
      if (!isNonEmptyString(def.expected)) errors.push(`defects[${idx}].expected must be non-empty`);
      if (!isNonEmptyString(def.actual)) errors.push(`defects[${idx}].actual must be non-empty`);
    });
  }
  return errors.length === 0
    ? { ok: true, data: input as unknown as DefectListFile, errors: [] }
    : { ok: false, errors };
}
