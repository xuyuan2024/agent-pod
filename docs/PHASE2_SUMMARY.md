# Agent Pod · Phase 2.1.3 持久 Bot 框架与三层写保护记忆实现说明

本文档严格对照当前源码与已运行通过的自动化测试范围，总结 Phase 2 / 2.1 / 2.1.1 / 2.1.2 / 2.1.3 落地能力与已验证边界。

---

## 1. 核心架构与数据模型（`SCHEMA_VERSION = 9`）

| 模块 | 存储与实现位置 | 核心机制与已验证边界 |
| :--- | :--- | :--- |
| **未来版本预检与物理迁移** | `src/core/db.mjs` | 对已存在物理数据库，在开启读写与设置 `WAL` 之前先以 `readOnly: true` 校验 `schema_version <= SCHEMA_VERSION`（测试覆盖默认 journal mode 下原文件逐字节相同与零 `-wal/-shm`）；v5/v6→v9 迁移先在事务内删除旧唯一索引并快照 `temp._pre_migration_sessions` 保留迁移前原始外成员证据，再依次依据不可变 `task_runs.bot_id`、保留内置引擎名或整条线程 `task_runs` 与快照均无外成员且满足 `bots.created_at <= ps.created_at` 及 slug 一致的单 Bot 线程回填，无法满足上述证据的遗留会话统一标为 `INVALIDATED`（`legacy_unverified:<binding_id>`） |
| **不可变 `member_key` 与配置代次协调** | `src/core/bots.mjs`, `src/core/hub.mjs` | 持久 Bot 使用不可变 `bot_id` 作为 `provider_sessions.member_key` 与 `activeThreadBotTurns` 键（内置引擎使用规范 `@slug`）；`bots.session_generation` 在 `provider`、`SOUL.md`、`status`、`granted_user_sections` 或 `allowed_user_sections` 变更时单调递增并失效已有 `ACTIVE` Session；`task_runs.bot_session_generation` 记录启动时代次，完成绑定（含恢复路径）若代次失配或 Bot 非活跃，则记录为 `INVALIDATED` 而非 `ACTIVE` |
| **跨 SQLite 与文件系统的目录化暂存日志与提交凭证** | `src/core/bots.mjs`, `src/core/db.mjs` (`committed_fs_txns`, `.runtime/fs_txn/<tx_id>/`) | 每笔 Bot/记忆变更先在 `.runtime/fs_txn/<tx_id>/` 落盘严格校验结构的 `manifest.json` + 独立分文件 `prev_*.blob` / `next_*.blob`（单文件各自受 1 MiB 读限，实测 615 KiB `MEMORY.md` 正常回滚），并在同一 SQLite 写事务内写入 `committed_fs_txns(tx_id)` 唯一提交凭证；重启恢复严格校验 manifest 必填字段（兼容 `bot_create` 的 `base_revision: 0`）、事务类型对应文件集合与目标目录存在性，以 `committed_fs_txns` 判定前滚或回滚（已实测真实 `bot_create` 日志的未提交回滚、已提交前滚及二次重启幂等），对非法 JSON、缺 `files` 字段或目标目录缺失均 fail-closed 抛出 `FS_TXN_RECOVERY_FAILED` 阻断启动并保留日志与 `bot_inbox` 告警；在线补偿失败自动抛出 `FS_COMPENSATION_FAILED` 并将对应 Bot 纳入 `quarantinedBots` 阻断后续写入（`BOT_RECOVERY_QUARANTINED`） |
| **`USER.md` 管理员授权上限** | `src/core/memory.mjs`, `src/core/bots.mjs`, `bin/agent-pod.mjs` | `granted_user_sections` 仅允许 `local_admin` 通过 `bot_grant_user_sections` / CLI 授予或撤销；MCP `allowed_user_sections` 只能在其子集内缩减（越权抛 `USER_SECTION_NOT_GRANTED`，禁用通配符）；`parseUserMdSections` 围栏代码块感知，遇重复或缩进歧义 `##` 标题 fail-closed 抛出 `MALFORMED_USER_MD` |
| **单遍围栏感知 `MEMORY.md` 与逐字节 `memory_undo`** | `src/core/memory.mjs`, `src/core/bots.mjs` | 单遍围栏感知扫描逐行保留原始 `lineEol`（支持纯 LF、纯 CRLF、混合 LF/CRLF 与无末尾换行）及已有事实的原始空白；围栏代码块（` ``` ` / `~~~`）内伪标题与伪事实行原样保留；重复/缩进 `## Learned Facts` 拒写 (`MALFORMED_MEMORY_STRUCTURE`)；`## User Notes` 逐字节不变；`memory_undo` 禁止撤销 `init`/`conflict` 及非最新修订、独立双校验调用方 `expected_sha256` 与最新受管基线 `next_sha256`，直接切片还原历史 `## Learned Facts` 原始字节（实测混合换行、无末尾换行、非规范空白及围栏前事实均逐字节还原） |
| **文件系统路径与符号链接防线** | `src/core/config.mjs`, `src/core/memory.mjs` | 数据根与关键子目录启动时经 `lstatSync` 检查与规范化；逐段 `lstatSync` 校验全部祖先路径并结合 `O_NOFOLLOW`、`fstatSync`、`fchmodSync` 与传播真实 I/O 错误的 `fsyncSync` 阻断普通与悬空符号链接 |
| **可信记忆来源门控** | `src/core/bots.mjs` | 传入 `source_run_id` 或仅传 `source_task_id` 时均校验归属、终态 `SUCCEEDED` 及全部 Run 的 64 位已验签 `events_sha256`（`verified_run:*` / `verified_task:*`） |
| **结构化隔离跨 Bot 咨询 `pod_bot_ask`** | `src/core/hub.mjs`, `src/core/memory.mjs` | 独立 `buildCrossBotAskPreamble` 隐私契约置顶，不读取也不注入目标 Bot 的 `SOUL.md`、`MEMORY.md` 与 `USER.md`（仅注入显式 `public_summary`）；单次 `BEGIN IMMEDIATE` 事务原子执行谱系绑定幂等、沿 `parent_task_id` 真实祖先链按 `bot_id` 判环（支持合法兄弟分支）、父任务请求方反冒充、双方 `allow_cross_bot_ask`、3 跳与每根 6 次并发预算预留及 `RUNNING` 审计入库，启动恢复对账孤儿 `RUNNING` 审计行；测试覆盖成功路径（`answer` / `thread_messages` / `bot_inbox` / 多页 `get_run_page` 正向断言）及真实失败路径（`error_message` / `thread_messages` / `bot_inbox` / `get_run_page`）反回显金丝雀检查 |
| **持久化 `system_delivery` 与只读工作台** | `src/core/hub.mjs`, `src/hooks/pre_tool_use.mjs`, `src/mcp/server.mjs`, `src/mcp/ui/workbench.mjs` | `system_delivery_windows` 持久化于 SQLite（Hub 重启后仍拦截重入；宿主自动唤醒仍默认关闭）；收件箱读写归属仅模型可见的 `pod_bot_manage`，`pod_workbench` 保持严格只读 `overview`；工作台在每次 `tool-result` 切换上下文时递增 `viewGeneration` 并清空旧令牌与分页缓存（已通过 `node:vm` 实测乱序异步返回丢弃与空令牌清空） |

---

## 2. MCP 工具与管理 CLI

- **MCP 工具（全量受 `PreToolUse` Hook 单次票据、`args_sha256`、`_pod_tool_call_id` 与 `trusted_workspace_roots` 保护）**：
  - `pod_bot_manage`（仅 `model` 可见）：`list` / `get` / `create` / `update` / `memory_append` / `memory_forget` / `memory_revisions` / `memory_undo` / `item_list` / `item_add` / `item_update` / `item_complete` / `item_delete` / `inbox_list` / `inbox_mark_read` / `inbox_ack_all` / `ask_audit`
  - `pod_bot_ask`：结构化隔离的隐私保护跨 Bot 咨询
  - `pod_workbench`（`['model', 'app']` 可见）：严格只读 `overview`
- **Admin CLI (`bin/agent-pod.mjs`)**：`bots list`、`bots grant-user-sections <bot_id|slug> [sections...]`、`user-md show`、`user-md set-section <section> <content...>`。
