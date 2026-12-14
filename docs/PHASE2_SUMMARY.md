# Agent Pod · Phase 2.1.1 持久 Bot 框架与三层写保护记忆实现说明

本文档严格对照当前源码与已运行通过的自动化测试范围，总结 Phase 2 / 2.1 / 2.1.1 落地能力与已验证边界。

---

## 1. 核心架构与数据模型（`SCHEMA_VERSION = 7`）

| 模块 | 存储与实现位置 | 核心机制与已测试边界 |
| :--- | :--- | :--- |
| **未来版本预检与物理迁移** | `src/core/db.mjs` | 对已存在物理数据库，在开启读写与设置 `WAL` 之前先以 `readOnly: true` 校验 `schema_version <= SCHEMA_VERSION`，拒绝高版本数据库且保持原文件字节与 `journal_mode` 不变、不生成 `-wal/-shm`；v5→v7 历史 `provider_sessions` 仅依据不可变 `task_runs.bot_id`、保留内置引擎名或满足 `bots.created_at <= ps.created_at` 的单 Bot 线程回填，无法唯一确定归属的一律 fail-closed 标记为 `INVALIDATED`（`legacy_unverified:<binding_id>`） |
| **不可变 `member_key` 与配置代次协调** | `src/core/bots.mjs`, `src/core/hub.mjs` | 持久 Bot 使用不可变 `bot_id` 作为 `provider_sessions.member_key` 与 `activeThreadBotTurns` 键（内置引擎使用规范 `@slug`）；`bots.session_generation` 在 `provider`、`SOUL.md`、`granted_user_sections`、`allowed_user_sections` 或状态变更时单调递增并失效已有 `ACTIVE` Session；`task_runs.bot_session_generation` 记录启动时代次，完成绑定（含崩溃恢复路径）若发现代次失配或 Bot 非活跃，则直接记录为 `INVALIDATED` 而非 `ACTIVE` |
| **跨 SQLite 与文件系统的持久化事务日志** | `src/core/bots.mjs` (`.runtime/fs_txn/`), `src/core/hub.mjs` | `createBot` / `updateBot` / `grantUserSections` / `mutateBotMemory` / `undoBotMemory` 在触碰目标目录与文件前先落盘原子暂存日志；事务异常即时按日志回滚且补偿失败不再静默吞错（抛出 `FS_COMPENSATION_FAILED` 并写 `bot_inbox` 告警）；Hub 启动恢复（`recoverInFlightTasks`）自动扫描 `.runtime/fs_txn/*.json`，按 SQLite `bots.revision` 确定性回滚未提交磁盘变更或前滚已提交变更 |
| **`USER.md` 管理员授权上限** | `src/core/memory.mjs`, `src/core/bots.mjs`, `bin/agent-pod.mjs` | `granted_user_sections` 仅允许 `local_admin` 通过 `bot_grant_user_sections` / CLI 授予或撤销；MCP `allowed_user_sections` 只能在其子集内缩减（越权抛 `USER_SECTION_NOT_GRANTED`，禁用通配符）；`parseUserMdSections` 围栏代码块感知，遇重复或缩进歧义 `##` 标题 fail-closed 抛出 `MALFORMED_USER_MD` |
| **单遍围栏感知 `MEMORY.md` 与 `memory_undo`** | `src/core/memory.mjs`, `src/core/bots.mjs` | 单次围栏感知扫描同时处理标题与 `- [fact:...]` 事实行，围栏代码块（` ``` ` / `~~~`）内的伪标题与伪事实行原样保留不移位；重复/缩进 `## Learned Facts` 拒写 (`MALFORMED_MEMORY_STRUCTURE`)；`## User Notes` 逐字节不变；`memory_undo` 禁止撤销 `init`/`conflict` 及非最新修订、独立双校验调用方 `expected_sha256` 与最新受管基线 `next_sha256`，且仅反向修改 `## Learned Facts` |
| **文件系统路径与符号链接防线** | `src/core/config.mjs`, `src/core/memory.mjs` | 数据根与关键子目录启动时经 `lstatSync` 检查与规范化；逐段 `lstatSync` 校验全部祖先路径并结合 `O_NOFOLLOW`、`fstatSync` 与 `fchmodSync` 阻断普通与悬空符号链接（缩减而非宣称绝对消除 OS 级 TOCTOU 窗口） |
| **可信记忆来源门控** | `src/core/bots.mjs` | 传入 `source_run_id` 或仅传 `source_task_id` 时均校验归属、终态 `SUCCEEDED` 及全部 Run 的 64 位已验签 `events_sha256`（`verified_run:*` / `verified_task:*`） |
| **结构化隔离跨 Bot 咨询 `pod_bot_ask`** | `src/core/hub.mjs`, `src/core/memory.mjs` | 独立 `buildCrossBotAskPreamble` 隐私契约置顶，**不读取也不注入**目标 Bot 的 `SOUL.md`、`MEMORY.md` 与 `USER.md`（仅注入显式 `public_summary`）；单次 `BEGIN IMMEDIATE` 事务原子执行谱系绑定幂等、沿 `parent_task_id` 真实祖先链按 `bot_id` 判环（支持合法兄弟分支）、父任务请求方反冒充、双方 `allow_cross_bot_ask`、3 跳与每根 6 次并发预算预留及 `RUNNING` 审计入库，启动恢复对账孤儿 `RUNNING` 审计行；测试通过反回显金丝雀验证成功路径（`answer` / `thread_messages` / `bot_inbox` / 多页 `get_run_page` 均含正向存在性断言）及真实失败路径（`error_message` / `thread_messages` / `bot_inbox` / `get_run_page`）无私密金丝雀泄露 |
| **持久化 `system_delivery` 与只读工作台** | `src/core/hub.mjs`, `src/hooks/pre_tool_use.mjs`, `src/mcp/server.mjs`, `src/mcp/ui/workbench.mjs` | `system_delivery_windows` 持久化于 SQLite（Hub 重启后仍拦截重入；宿主自动唤醒仍默认关闭）；收件箱读写操作归属仅模型可见的 `pod_bot_manage`，`pod_workbench` 保持严格只读 `overview`；工作台在每次 `tool-result` 切换上下文时递增 `viewGeneration` 并清空旧令牌与分页缓存（已通过 `node:vm` 实测乱序异步返回丢弃与空令牌清空） |

---

## 2. MCP 工具与管理 CLI

- **MCP 工具（全量受 `PreToolUse` Hook 单次票据、`args_sha256`、`_pod_tool_call_id` 与 `trusted_workspace_roots` 保护）**：
  - `pod_bot_manage`（仅 `model` 可见）：`list` / `get` / `create` / `update` / `memory_append` / `memory_forget` / `memory_revisions` / `memory_undo` / `item_list` / `item_add` / `item_update` / `item_complete` / `item_delete` / `inbox_list` / `inbox_mark_read` / `inbox_ack_all` / `ask_audit`
  - `pod_bot_ask`：结构化隔离的隐私保护跨 Bot 咨询
  - `pod_workbench`（`['model', 'app']` 可见）：严格只读 `overview`
- **Admin CLI (`bin/agent-pod.mjs`)**：`bots list`、`bots grant-user-sections <bot_id|slug> [sections...]`、`user-md show`、`user-md set-section <section> <content...>`。
