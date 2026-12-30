# PM Charter Proposals（宪章修订提案区）

PM Agent 不能直接修改受保护的 `PM/.pi/AGENTS.md`。当 PM 发现核心流程或红线需要迭代时，可在本目录创建 `<PROP-ID>.json` 提案，由最外层 Leader 审阅批准后合入：

```json
{
  "id": "PROP-PM-001",
  "role": "pm",
  "title": "在 PRD 中强制增加幂等性检查章节",
  "rationale": "最近两次支付接口返工均因未定义重复请求幂等行为导致。",
  "targetSubpath": ".pi/AGENTS.md",
  "sectionHeading": "PRD 强制检查项补充",
  "proposedAddition": "- 凡涉及状态变更或资金/写操作接口，PRD 必须明确幂等键与重放策略。",
  "status": "pending",
  "createdAt": "2026-12-30T00:00:00.000Z"
}
```
