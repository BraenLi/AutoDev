---
name: agent-evolution
description: Leader governance playbook for inspecting PM/Dev/QA cell health, reviewing charter proposals, and triggering periodic self-purification.
---

# Leader 跨目录进化与自净化治理手册

## 1. 何时触发单元格巡检
- 某次任务返工轮次 `>= 2` 时；
- 每完成 5 个任务进行例行复盘时；
- 人类反馈某阶段（需求、编码或验收）存在系统性短板时。

## 2. 巡检步骤
1. 调用 `get_cell_health()` 查看 `PM/`、`Dev/`、`QA/` 的记忆体量、Skill 数量与待审提案数。
2. 调用 `list_proposals()` 审阅子 Agent 写入 `<Cell>/proposals/` 的宪章修订提案：
   - **严防放水**：凡试图削弱质量门禁、放宽只读隔离或降低验收标准的提案一律 `reject`。
   - **鼓励提效**：能补全盲区、明确边界规范、沉淀高价值工程准则的提案，通过 `review_proposal(..., decision="approve")` 安全合入对应 `<Cell>/.pi/AGENTS.md`。
3. 当 `needsPurification === true` 或返工模式重复出现时，调用 `dispatch_purification(role, focus)`：
   - 子 Agent 会在无业务代码写权限的纯净上下文中整理、合并重复记忆与 Skill，消除 Context Rot。
4. 重要进化变更建议通过独立 Git Commit（如 `chore(qa): purify regression skills`）归档，与 `product/` 业务提交解耦，便于随时回滚。
