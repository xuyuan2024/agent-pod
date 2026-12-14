# Agent Pod · Phase 2 / 2.1 持久 Bot 框架与三层防篡改记忆系统实现说明

在通过 Codex Phase 1.2.4 正式准入（`8da5f30` -> `🟢 GO`）并逐项闭环 Codex Phase 2 审计报告（`docs/CODEX_PHASE2_AUDIT.md` 全部 **3 项 P0、7 项 P1、5 项 P2**）后，Phase 2.1 持久 Bot 框架、三层写保护 Markdown 记忆、结构化隔离跨 Bot 咨询（`pod_bot_ask`）、置顶清单与严格只读工作台已完成落地与自动化验证。

---

## 1. 核心架构与数据模型（`SCHEMA_VERSION = 6`）

| 新增/加固对象 | 存储位置 | 核心不变式与已验证边界 |
| :--- | :--- | :--- |
| **未来版本拒绝与物理迁移 (`db.mjs`)** | SQLite `schema_meta` | 建表前先检 `schema_version > SCHEMA_VERSION`，遇到更高版本数据库直接 fail-closed 抛出 `UNSUPPORTED_FUTURE_SCHEMA_VERSION` 且零写入；物理 v1/v3/v4 -> v6 迁移自动补全 `provider_sessions.member_key` 并支持二次重开 |
| **`bots` 与不可变 `member_key` (`bots.mjs`, `hub.mjs`)** | SQLite `bots` + `~/PersonalBots/bots/<slug>/{bot.json, SOUL.md, MEMORY.md}` | 不可变 `bot_id` 作为 `provider_sessions.member_key` 与 `activeThreadBotTurns` 键（内置引擎使用规范 `@slug`），彻底消除重命名与 slug 回收后的 Session 串话；更改 `provider`、`SOUL.md` 或撤销 `USER.md` 段落授权时自动将旧 `ACTIVE` Session 标为 `INVALIDATED`；`personal_global` 非所有者仅可发现与调用公共摘要，禁止读取原文 `SOUL.md` / `MEMORY.md` / 修订历史 |
| **`USER.md` 管理端授权上限 (`memory.mjs`, `bots.mjs`)** | `~/PersonalBots/USER.md` + `bots.granted_user_sections_json` | `granted_user_sections` **仅限 `local_admin` 通过 `bot_grant_user_sections` / CLI 授予或撤销**；MCP `allowed_user_sections` 只能在已授权集合内取子集/缩减（越权抛 `USER_SECTION_NOT_GRANTED`，通配符禁止）；`parseUserMdSections` 围栏代码块感知，遇重复或缩进歧义 `##` 标题 fail-closed 抛出 `MALFORMED_USER_MD` |
| **三层写保护 `MEMORY.md` 与 `memory_undo`** | `MEMORY.md` + SQLite `memory_revisions` | 围栏代码块感知解析，检测重复/歧义 `## Learned Facts` 拒绝自动写入 (`MALFORMED_MEMORY_STRUCTURE`)；`## User Notes` 与尾部人工段落全程**逐字节保护不变**；`memory_undo` 严格排除 `init`/`conflict`、默认仅撤销最新受管修订、**独立双校验**调用方 `expected_sha256` 与最新受管基线 `next_sha256`，且撤销时仅还原 `## Learned Facts`；SQLite 事务失败触发磁盘反向回滚补偿；`lstatSync` 逐段祖先链校验与 `O_NOFOLLOW` 捕获悬空符号链接与 TOCTOU |
| **可信来源门控 (`bots.mjs`)** | `bot_memory_append` | `source_run_id` 与仅传 `source_task_id` 均强校验归属、终态 `SUCCEEDED` 与全部 Run 的 64 位已验签 `events_sha256` (`verified_run:*` / `verified_task:*`) |
| **结构化隐私隔离 `pod_bot_ask` (`hub.mjs`, `memory.mjs`)** | SQLite `bot_ask_audit` (`UNIQUE(child_task_id)`) + `tasks` 谱系列 | 跨 Bot 咨询使用独立 `buildCrossBotAskPreamble`，**物理不注入**目标 Bot 的 `SOUL.md`、`MEMORY.md` 与 `USER.md`（仅注入显式 `public_summary` 并将隐私契约置顶），经反回显金丝雀测试验证全部出口（`answer` / `error_message` / `thread_messages` / `bot_inbox` / `getRunOutputPage`）零泄露；单次 `BEGIN IMMEDIATE` 事务原子执行幂等校验（绑定完整谱系）、沿 `parent_task_id` 真实祖先链按不可变 `bot_id` 判环（不误判合法兄弟分支）、防冒充父任务请求方校验、双方 `allow_cross_bot_ask`、3 跳与每根 6 次并发预算预留，并先提交 `RUNNING` 审计再启动 Supervisor（启动恢复对账孤儿审计行） |
| **持久化 `system_delivery` 与只读工作台 (`hub.mjs`, `server.mjs`, `workbench.mjs`)** | SQLite `system_delivery_windows` + MCP App | `system_delivery` 防重入窗口持久化于 SQLite（Hub 重启不失效；宿主自动唤醒仍默认关闭）；收件箱读写迁移至仅模型可见的 `pod_bot_manage`，`pod_workbench` 保持严格只读 `overview`；工作台在每次 `tool-result` 切换上下文时递增 `viewGeneration` 并重置令牌与分页缓存 |

---

## 2. MCP 工具与管理 CLI

- **MCP 工具（全量受 `PreToolUse` Hook 单次票据、`args_sha256`、`_pod_tool_call_id` 与 `trusted_workspace_roots` 保护）**：
  - `pod_bot_manage`（仅 `model` 可见）：`list` / `get` / `create` / `update` / `memory_append` / `memory_forget` / `memory_revisions` / `memory_undo` / `item_list` / `item_add` / `item_update` / `item_complete` / `item_delete` / `inbox_list` / `inbox_mark_read` / `inbox_ack_all` / `ask_audit`
  - `pod_bot_ask`：结构化隔离的隐私保护跨 Bot 咨询
  - `pod_workbench`（`['model', 'app']` 可见）：严格只读 `overview`
- **Admin CLI (`bin/agent-pod.mjs`)**：`bots list`、`bots grant-user-sections <bot_id|slug> [sections...]`、`user-md show`、`user-md set-section <section> <content...>`。
