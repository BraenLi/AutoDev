# Product Workspace

本目录为目标商用产品代码区（与 AutoDev 多智能体研发系统位于同一代码仓中）。

- **`PM/` 单元格**：可只读检索本目录代码以进行需求分析与影响面评估，无写入权限。
- **`Dev/` 单元格**：在隔离的 Git Worktree（`runtime/workspaces/dev/<TASK_ID>/product/`）中进行商用代码开发、单测与提交；严禁修改 `Dev/.pi/AGENTS.md`、`PM/`、`QA/`、根目录 `.pi/` 与 `core/`。
- **`QA/` 单元格**：在隔离的只读 Git Worktree（`runtime/workspaces/qa/<TASK_ID>/`）中检出 Dev 交付的精确 `commit_sha` 进行独立测试与验收，严禁修改本目录业务源码。
