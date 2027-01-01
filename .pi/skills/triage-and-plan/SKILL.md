---
name: triage-and-plan
description: Leader triage playbook for evaluating human requests, deciding whether to auto-flow or escalate, and handling QA rework loops.
---

# Leader Triage & Orchestration Playbook

## 1. 接单评估（Intake）
- 明确目标是否属于 `product/` 业务范围。
- 若指令包含核心业务未知数（例如付费策略、权限角色、不可逆数据删除规则），先向人类澄清再立项。
- 否则立即调用 `task_create`，推进至 `DISCOVERY`，派发 `pm`。

## 2. PRD 审查门禁（Discovery → Development）
读取 `artifacts/pm/open-questions.md` 与 `acceptance-criteria.json`：
- 若存在 `blocking: true` 未决项 → 推进至 `AWAITING_DECISION`，调用 `request_human_decision` 呈现 PM 建议选项。
- 若无阻塞项且每条 AC 均可验证 → 直接推进至 `DEVELOPMENT`，派发 `dev`。

## 3. 验收结果分流（Acceptance → Release / Rework）
读取 `artifacts/qa/acceptance-report.json` 与 `defects.json`：
- `verdict === "PASS"` → 推进至 `READY_TO_RELEASE`；若 `releaseGate === "human_approval"` 则请求发布确认，确认后调用 `release_delivery(taskId, confirmedByHuman=true)` 合入业务分支、清理 Worktree 并自动进入 `COMPLETED`。
- `verdict === "FAIL"` → 推进至 `REWORK`：
  - 检查 `reworkBudgetRemaining`：若为 0，立即推进至 `AWAITING_DECISION` 汇报根因。
  - 若缺陷主因为 `spec_gap` → 转回 `DISCOVERY` 派发 `pm` 更新需求与 AC。
  - 若缺陷主因为 `code_bug` 或 `security` → 转回 `DEVELOPMENT` 派发 `dev`（省略 `sessionMode` 以自动遵循分层策略：第 1 轮返工 `resume`，连续返工 `>= 2` 轮自动冷启 `new` 打破思维定式），附带 `artifacts/qa/defects.json`。
