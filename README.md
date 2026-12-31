# AutoDev

基于 **Pi CLI (`@mariozechner/pi-coding-agent`)** 的多智能体全自动研发产品系统，采用**方案 C（根目录自治单元格 + 分层护栏）**架构。

## 根目录自治布局

```text
AutoDev/
├── .pi/           # 最外层 Leader（根目录直跑 pi 即 Leader，编排研发并治理进化）
├── PM/            # 需求洞察与管理自治单元格（cd PM && pi 原生即 PM）
├── Dev/           # 商用代码交付自治单元格（cd Dev && pi 原生即 Dev）
├── QA/            # 独立测试验收自治单元格（cd QA && pi 原生即 QA）
├── core/          # 极薄不可变底座（contracts / harness / hub / channels）
├── config/        # autodev.json 与飞书配置模板
├── product/       # 同仓目标商用产品代码区（Dev/QA 经 Worktree 隔离操作）
└── runtime/       # 任务账本、sessions、logs、Git Worktrees（.gitignore）
```

### 核心特性

- **路径即角色**：每个研发角色拥有独立一级目录及 `.pi/` 载体，支持 `cd PM && pi` / `cd Dev && pi` / `cd QA && pi` 单点调试。
- **可控自净化与自进化**：各子 Agent 可自主维护自身 `.pi/skills/`、`memory/`、`proposals/`（及 `QA/suites/`）；自身宪章 `.pi/AGENTS.md` 与底座 `core/` 受外置 `path-guard` 锁死，仅可经提案由 Leader 审批修订或由 Leader 直接优化。
- **同仓防作弊隔离**：Dev 在独立 `autodev/<TASK_ID>` Worktree 中仅写 `product/`；QA 在独立只读 Worktree 检出精确 `commit_sha` 验收，严禁改动源码。
- **CLI + 飞书单权威协同**：`Leader Hub` 托管唯一 Leader Pi RPC 会话，CLI 与飞书共享同一任务态与交互审批卡片（同时支持飞书按钮回调与原话题自由文本裁决）。
- **非阻塞异步编排与双向问答**：支持异步派单（`dispatch_worker`）、实时进度查询（`inspect_worker`）、盘中 `steer` 纠偏、子 Agent `ask_leader` 快慢双轨问答（技术问题原地秒答 / 业务问题优雅挂起等人类回复后恢复原 Session 续跑），以及 Leader 会话优雅轮转（`/rotate`）与崩溃自愈。

## 各角色已安装的必需 Pi 插件（极简配置）

- **Leader** (`.pi/settings.json`)：`pi-resilient-retry`、`pi-web-search`（外加内置 `orchestrator.ts`、`human-bridge.ts`、`evolution.ts` 与 `pi` v1.12 原生 `pi mcp`）
- **PM** (`PM/.pi/settings.json`)：`pi-resilient-retry`、`pi-web-search`
- **Dev** (`Dev/.pi/settings.json`)：`pi-lsp`、`pi-resilient-retry`
- **QA** (`QA/.pi/settings.json`)：`@bacnh85/pi-review`、`pi-resilient-retry`

## 快速开始

```bash
# 1. 运行全套自动化测试
npm test

# 2. 初始化本地 Git 基线（Worktree 隔离需要 main 分支提交）
git init -b main && git add . && git commit -m "chore: bootstrap AutoDev"

# 3. 单机直连 Leader Pi TUI（或直接在根目录执行 pi）
npm run cli

# 4. 守护进程模式（CLI + 飞书双入口协同）
npm run daemon
npm run attach

# 5. 查看任务与各自治单元格健康度
npm run autodev -- task list
npm run autodev -- cell health
```

详细架构设计请参阅 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。
