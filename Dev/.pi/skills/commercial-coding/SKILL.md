---
name: commercial-coding
description: Commercial delivery standards, git commit workflow, and delivery-manifest.json schema for Dev Cell.
---

# Dev 商用代码交付规范

## 1. Git 提交前自检
- `git status --porcelain` 必须为空。
- `git diff --name-only <base_sha>..HEAD` 中所有文件必须位于 `product/` 内（不得包含 `Dev/`、`core/`、`.pi/` 等目录）。
- 使用 `git rev-parse HEAD` 获取精确 `commit_sha` 写入 `delivery-manifest.json`。

## 2. `delivery-manifest.json` 格式
```json
{
  "task_id": "TASK-YYYYMMDD-xxxx",
  "branch": "autodev/TASK-YYYYMMDD-xxxx",
  "base_sha": "0123456789abcdef...",
  "commit_sha": "fedcba9876543210...",
  "changed_files": ["product/src/feature.ts"],
  "build_command": "npm --prefix product run build",
  "test_command": "npm --prefix product test",
  "ac_mapping": { "AC-001": ["product/src/feature.ts"] },
  "known_limitations": []
}
```
