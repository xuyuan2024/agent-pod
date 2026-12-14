# Agent Pod · Phase 2 持久 Bot 框架与三层防篡改记忆系统实现说明

在通过 Codex Phase 1.2.4 正式准入（`8da5f30` -> `🟢 GO`）后，已完成 **Phase 2 持久 Bot 框架、三层写保护 Markdown 记忆、隐私保护跨 Bot 咨询（`pod_bot_ask`）、置顶清单与收件箱工作台集成** 的源码落地与自动化验证。

---

## 1. 核心架构与数据模型（`SCHEMA_VERSION = 5`）

| 新增/扩展对象 | 存储位置 | 核心不变式与安全边界 |
| :--- | :--- | :--- |
| **`bots`** (`src/core/db.mjs`, `src/core/bots.mjs`) | SQLite `bots` + `~/PersonalBots/bots/<slug>/{bot.json, SOUL.md, MEMORY.md}` | 不可变 `bot_id` + 可变 `slug`（严格正则 `^@[a-z][a-z0-9_-]{1,31}$`，禁保留名、禁符号链接、禁活跃运行期重命名）；MCP 创建默认 `visibility = 'owner_only'` 且 `write_policy_max = 'readonly'`；仅所有者或 `local_admin` 可修改 Bot 配置与记忆 |
| **`USER.md` 命名段落投影** (`src/core/memory.mjs`) | `~/PersonalBots/USER.md` | **仅限人类与 `local_admin` 读写**（MCP/LLM 零写接口）；每个 Bot 通过 `allowed_user_sections` 显式声明授权可读的 `## <Section>` 名称（禁用通配符 `*`），默认空列表 fail-closed 零注入 |
| **双区 `MEMORY.md` + `memory_revisions`** | `MEMORY.md` + SQLite `memory_revisions` | 强制分离 `## User Notes`（人类手写专属区，自动写入逐字节保护不变）与 `## Learned Facts`（受控 `append`/`forget` 并中和标题注入）；每次写前在 SQLite 事务内重测磁盘 SHA-256 并存快照；若 `expected_sha256` 不匹配或存在人工并发修改，**绝不覆盖原文件**，自动落盘 `MEMORY.conflict-*.md` 冲突副本并投递 `action_required` 至 `bot_inbox`；`memory_undo` 同样检测人类较新编辑防止误回滚 |
| **可信记忆摄取门控** (`src/core/bots.mjs`) | `bot_memory_append` | 传入 `source_run_id` / `source_task_id` 时强校验 SQLite 归属、终态 `SUCCEEDED` 与 64 位已验签 `events_sha256`，严格拒绝 `FAILED` / `INTERRUPTED` / `RUNNING` 或跨会话输出 (`UNTRUSTED_MEMORY_SOURCE`) |
| **隐私保护跨 Bot 咨询 `pod_bot_ask`** (`src/core/hub.mjs`) | SQLite `bot_ask_audit` + `tasks.(parent_task_id, root_task_id, hop_depth)` | 仅以独立临时只读会话（`ephemeral: true`, `write_policy: 'readonly'`）运行目标 Bot，注入最小化隐私契约，返回值永不含原始 `MEMORY.md` / `SOUL.md` / `USER.md`；**基于 SQLite 权威谱系（绝不信任调用方声明）** 执行环路检测 (`BOT_ASK_CYCLE_DETECTED`)、最大 3 跳 (`BOT_ASK_HOP_LIMIT_EXCEEDED`)、每根任务最多 6 次 (`BOT_ASK_BUDGET_EXCEEDED`)、`allow_cross_bot_ask` 开关、`system_delivery` 重入封堵与完整审计落库 |
| **`pinned_items` 与 `bot_inbox`** | SQLite `pinned_items` / `bot_inbox` + `workbench.mjs` | 严格按 `owner_conversation_id` 会话隔离（无归属与跨会话均 fail-closed `RESOURCE_OWNERSHIP_DENIED`）；`pod_workbench` 新增 `inbox_list` / `inbox_mark_read` / `inbox_ack_all`；工作台新增**严格只读** `Bots 与清单` 标签页（仅展示元数据，绝不向 iframe 暴露原始 `MEMORY.md` 或写能力） |

---

## 2. 新增 MCP 工具与管理 CLI

- **MCP 工具（全部受 `PreToolUse` Hook 单次票据、`args_sha256`、`_pod_tool_call_id` 与 `trusted_workspace_roots` 保护）**：
  - `pod_bot_manage`：`list` / `get` / `create` / `update` / `memory_append` / `memory_forget` / `memory_revisions` / `memory_undo` / `item_list` / `item_add` / `item_update` / `item_complete` / `item_delete` / `ask_audit`
  - `pod_bot_ask`：受审计的隐私保护跨 Bot 咨询
  - `pod_workbench`：兼容原有 `overview`，新增 `inbox_list` / `inbox_mark_read` / `inbox_ack_all`
- **Admin CLI (`bin/agent-pod.mjs`)**：新增 `bots list`、`user-md show`、`user-md set-section <section> <content...>`。

---

## 3. 自动化测试覆盖

- `tests/phase2_bots_memory_and_ask.test.mjs`：
  - `P2-1`：Bot 注册表、不可变 `bot_id` 重命名与活跃态拦截、可见性跨会话隔离、符号链接/通配符/写权限拦截
  - `P2-2`：`USER.md` 命名段落投影（禁泄未授权段）、`## User Notes` 逐字节保护与标题注入中和、可信来源门控（拒 `FAILED` 与跨会话）、并发人工编辑冲突保底（写入与 `undo` 双覆盖）与收件箱告警
  - `P2-3 & P2-4`：`pod_bot_ask` 隐私契约、幂等去重、自环/双跳环路/超 3 跳/禁问拦截与 `bot_ask_audit` 审计、`system_delivery` 重入拦截、`pinned_items` CRUD 与 `bot_inbox` 跨会话隔离、只读工作台概览核验
- 全量回归同时覆盖 `tests/hub_lock_and_recovery.test.mjs`、`tests/hook_and_t03_host.test.mjs` 与 `tests/codex_adapter_e2e.test.mjs`。
