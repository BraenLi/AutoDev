---
name: prd-authoring
description: Standard templates and JSON schemas for PM Cell artifacts (PRD.md, acceptance-criteria.json, task-dag.json, open-questions.md).
---

# PM 需求与验收标准编写规范

## 1. `acceptance-criteria.json` 格式
```json
{
  "task_id": "TASK-YYYYMMDD-xxxx",
  "version": "1.0",
  "criteria": [
    {
      "id": "AC-001",
      "description": "清晰描述可观察的用户或系统行为",
      "verification_type": "unit",
      "expected_behavior": "给出明确输入、输出、状态码或边界条件",
      "priority": "must"
    }
  ]
}
```
- `verification_type`：`unit` | `integration` | `e2e` | `manual` | `security`
- `priority`：`must` | `should` | `could`

## 2. `task-dag.json` 格式
```json
{
  "task_id": "TASK-YYYYMMDD-xxxx",
  "nodes": [
    {
      "id": "N1",
      "title": "实现核心数据模型与服务逻辑",
      "depends_on": [],
      "ac_ids": ["AC-001"]
    }
  ]
}
```

## 3. 自净化习惯
- 发现某类业务边界在验收阶段反复出现 `spec_gap` 时，将检查条目沉淀到 `PM/memory/` 或新 Skill，并在自净化任务时去重瘦身。
