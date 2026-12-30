# AutoDev 架构设计（方案 C：根目录自治单元格 + 分层护栏）

## 1. 核心架构理念

AutoDev 采用**纯 Pi CLI 底座 + 根目录一级自治单元格 + 双层权限护栏 + Leader 全局编排与进化治理**：

- **路径即角色（Pi-Native）**：
  - 仓库根目录的 `.pi/` 即最外层 **Leader Agent**，站在全局视角对接人类（CLI / 飞书），编排研发任务并优化下游子 Agent。
  - 根目录一级平铺三大研发自治单元格 **`PM/`**、**`Dev/`**、**`QA/`**，各自承载独立的 `.pi/`、经验记忆 `memory/`、提案区 `proposals/`（以及 `QA/suites/`）。在任意子目录直接执行 `cd PM && pi` 即可独立运行或单点调优对应角色。
- **双层权限分治（可自进化区 vs 不可变护栏区）**：
  - **可自进化与自净化区**：各子 Agent 拥有自身 `.pi/skills/`、`memory/`、`proposals/`（及 `QA/suites/`）的自主读写权，可在任务复盘或净化阶段沉淀领域经验、提炼技能、清理过期上下文。
  - **不可变红线与核心底座**：各子 Agent 的 `.pi/AGENTS.md`、`.pi/settings.json`、`.pi/extensions/`、其他角色单元格、Leader 根目录 `.pi/` 以及 `core/` 均受外置强制挂载的 `core/harness/src/extensions/path-guard.ts` 保护，防止 Reward Hacking 或自我放水。
  - **宪章进化闭环**：子 Agent 若认为自身核心红线需要迭代，可将结构化修订提案写入 `<Cell>/proposals/`，由外层 **Leader** 审阅批准后落盘到 `<Cell>/.pi/AGENTS.md` 并记录到 `runtime/evolution-ledger.jsonl`。
- **同仓业务隔离（Git Worktree）**：
  - Dev 的商用业务代码改动隔离在 `runtime/workspaces/dev/<TASK_ID>/product/` 分支 Worktree 中提交，绝不与 `Dev/memory/` 等自进化文件混在同一业务 PR；
  - QA 的验收隔离在 `runtime/workspaces/qa/<TASK_ID>/` 只读 detached Worktree 中检出精确 `commit_sha`，严禁修改业务源码。

## 2. 系统分层拓扑

```mermaid
flowchart TD
    HumanCLI["CLI 终端 (根目录 pi / autodev attach)"]
    HumanFeishu["飞书群聊/私聊 (事件回调 + 交互卡片)"]

    subgraph AccessLayer["统一接入层 (core/hub & core/channels)"]
        FeishuGW["Feishu Channel Adapter (验签 / 话题路由 / 交互卡片)"]
        Hub["Leader Hub (单权威会话 / Unix Socket / DecisionBus)"]
    end

    subgraph LeaderRoot["最外层总控智能体 (根目录 .pi/)"]
        Leader["Leader Agent (全局编排 + 跨目录优化)"]
        OrchExt["orchestrator.ts (派单 / 纠偏 / 状态机)"]
        BridgeExt["human-bridge.ts (通知 / 审批挂起)"]
        EvoExt["evolution.ts (健康检查 / 提案审批 / 自净化调度)"]
        Leader --- OrchExt
        Leader --- BridgeExt
        Leader --- EvoExt
    end

    subgraph CoreHarness["不可变公共底座 (core/harness)"]
        WM["WorkerManager (pi --mode rpc / 预算熔断 / ContractGate)"]
        WT["WorktreeManager (同仓 Dev 分支 & QA 只读检出)"]
        EvoMgr["EvolutionManager (提案审批 / 自净化 / 进化审计账本)"]
        Guard["外置 path-guard.ts (强制挂载硬守卫)"]
    end

    subgraph Cells["根目录三大自治单元格 (各自承载 .pi/ + memory/ + proposals/)"]
        PMCell["PM/ (需求洞察与管理 | 自进化: .pi/skills, memory, proposals)"]
        DevCell["Dev/ (商用代码交付 | 自进化: .pi/skills, memory, proposals)"]
        QACell["QA/ (独立测试验收 | 自进化: .pi/skills, memory, suites, proposals)"]
    end

    subgraph ProductZone["目标商用产品区 (同仓 Worktree 隔离)"]
        Product["product/ (Dev 在独立分支可写, PM/QA 严格只读)"]
    end

    HumanCLI <--> Hub
    HumanFeishu <--> FeishuGW <--> Hub
    Hub <-->|"JSONL RPC"| Leader

    OrchExt --> WM --> WT
    EvoExt --> EvoMgr
    WM -->|"强制挂载 path-guard"| PMCell
    WM -->|"强制挂载 path-guard"| DevCell
    WM -->|"强制挂载 path-guard"| QACell
    Guard -.-> PMCell
    Guard -.-> DevCell
    Guard -.-> QACell
    Leader -.->|"全局优化与提案合入"| PMCell
    Leader -.->|"全局优化与提案合入"| DevCell
    Leader -.->|"全局优化与提案合入"| QACell

    DevCell -->|"Dev Worktree"| Product
    PMCell -.->|"只读"| Product
    QACell -.->|"只读 @commit_sha"| Product
```

## 3. 分层路径权限矩阵

| 角色 | 运行目录 (`cwd`) | 允许写入白名单（业务/任务 + 自进化区） | 严格只读 / 不可篡改红线 |
| :--- | :--- | :--- | :--- |
| **Leader** | 仓库根目录 | `PM/`、`Dev/`、`QA/`（跨目录优化）、任务账本（经工具） | 不直接编写 `product/` 业务源码 |
| **PM** | `runtime/tasks/<T>/artifacts/pm`（净化时为 `PM/`） | `artifacts/pm/`、`PM/.pi/skills/`、`PM/memory/`、`PM/proposals/` | `PM/.pi/AGENTS.md`、`product/`、`Dev/`、`QA/`、`.pi/`、`core/` |
| **Dev** | `runtime/workspaces/dev/<T>`（净化时为 `Dev/`） | `workspaces/dev/<T>/product/`、`artifacts/dev/`、`Dev/.pi/skills/`、`Dev/memory/`、`Dev/proposals/` | `Dev/.pi/AGENTS.md`、`PM/`、`QA/`、`.pi/`、`core/`、`artifacts/pm`、`artifacts/qa` |
| **QA** | `runtime/workspaces/qa/<T>`（净化时为 `QA/`） | `artifacts/qa/`、`workspaces/qa-runs/<T>/`、`QA/.pi/skills/`、`QA/memory/`、`QA/suites/`、`QA/proposals/` | `QA/.pi/AGENTS.md`、`workspaces/qa/<T>/product/`、`PM/`、`Dev/`、`.pi/`、`core/` |

## 4. 自净化与跨目录进化机制

1. **任务内自沉淀**：Worker 在完成任务后可将有价值的避坑规则或测试模式精简沉淀到自身 `memory/` 或 `.pi/skills/`。
2. **宪章修订提案**：Worker 若发现自身 `AGENTS.md` 存在规则冲突或缺失，提交 JSON 提案至 `<Cell>/proposals/`；Leader 通过 `list_proposals` / `review_proposal` 审核并决定是否合入 `<Cell>/.pi/AGENTS.md`。
3. **周期性自净化（Purification）**：Leader 通过 `get_cell_health` 监控各单元格记忆体量与待审提案；超阈值或返工率升高时，调用 `dispatch_purification` 在**无业务代码写权限**的安全上下文中触发对应单元格整理、去重与瘦身，所有进化动作记入 `runtime/evolution-ledger.jsonl`，并可按独立 Git Commit 回滚。

## 5. 各角色已安装的 Pi 插件矩阵（极简必需原则）

遵循 Pi 的极简主义原则，各角色仅保留**体积轻量、零冗余、直接赋能核心职责**的必需插件（`pi` v1.12 原生内置 `pi mcp`，安全红线由 `path-guard.ts` 负责，自净化由 `EvolutionManager` 负责，不重复引入重依赖插件）：

| 角色 | 配置文件 | 已安装必需插件 | 选型理由 |
| :--- | :--- | :--- | :--- |
| **Leader** | `.pi/settings.json` | `npm:pi-resilient-retry`、`npm:pi-web-search` | 长程编排防断线重试 + 模型原生联网检索与 URL 读取（零额外 API Key、0 依赖） |
| **PM** | `PM/.pi/settings.json` | `npm:pi-resilient-retry`、`npm:pi-web-search` | 长篇 PRD/AC 生成容错 + 模型原生联网检索与竞品/技术资料调研（零额外 API Key、0 依赖） |
| **Dev** | `Dev/.pi/settings.json` | `npm:pi-lsp`、`npm:pi-resilient-retry` | LSP 精准符号跳转与实时类型诊断提升商用代码准确率 + 编码容错 |
| **QA** | `QA/.pi/settings.json` | `npm:@bacnh85/pi-review`、`npm:pi-resilient-retry` | 专为只读隔离代码审计设计（契合 QA 红线）+ 回归验收容错 |

