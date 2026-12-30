---
name: acceptance-testing
description: Independent QA acceptance testing checklist and JSON schemas for QA Cell artifacts.
---

# QA 独立测试验收规范

## 1. `acceptance-report.json` 格式
```json
{
  "task_id": "TASK-YYYYMMDD-xxxx",
  "tested_commit_sha": "fedcba9876543210...",
  "verdict": "PASS",
  "summary": "全部 Must AC 验证通过，无 P0/P1/P2 缺陷。",
  "ac_results": [
    {
      "ac_id": "AC-001",
      "status": "passed",
      "evidence": "node --test -> 4/4 passed"
    }
  ],
  "quality_metrics": {
    "tests_total": 4,
    "tests_passed": 4,
    "tests_failed": 0,
    "build_passed": true,
    "security_issues": 0
  }
}
```

## 2. `defects.json` 格式
```json
{
  "task_id": "TASK-YYYYMMDD-xxxx",
  "tested_commit_sha": "fedcba9876543210...",
  "defects": [
    {
      "id": "DEF-001",
      "severity": "P1",
      "category": "code_bug",
      "title": "空输入未返回 400 错误",
      "related_ac": ["AC-001"],
      "repro_steps": ["调用 handleOrder({})"],
      "expected": "抛出 ValidationError",
      "actual": "抛出未捕获 TypeError"
    }
  ]
}
```

## 3. 回归沉淀
- 每次拦截到典型 P0/P1 缺陷后，可将通用回归检查用例沉淀到 `QA/suites/` 与 `QA/memory/`，在后续验收中复用。
