# Agent Pod · Phase 3 持久 Bot Group 团队协作与持续群聊实现说明

本文档严格对照当前源码与已运行通过的 5 文件 12 项自动化测试，总结 Phase 3 落地能力与已验证边界。

---

## 1. 核心数据模型与持久化（`SCHEMA_VERSION = 10`）

| 模块 | 存储与实现位置 | 核心机制与已验证边界 |
| :--- | :--- | :--- |
| **SQLite Schema v10 与平滑迁移** | `src/core/db.mjs` | 新增 `groups`、`group_members`（按不可变 `bot_id` 关联，成员 Bot 改名后群成员关系自动保持）、`group_memory_revisions`、`committed_group_fs_txns` 与 `group_orchestration_state`；为 `threads`/`tasks` 增加 `group_id`，为 `thread_messages` 增加 `reply_to_message_id` 与 `mentions_json`；保留启动前 `readOnly: true` 零写入未来版本预检（`v1/v3/v4/v5/v6 -> v10` 迁移与 `PRAGMA foreign_key_check` 全通过） |
| **持久 Group 文件与目录化事务恢复** | `src/core/groups.mjs`, `src/core/config.mjs` (`groups/<slug>/{group.json, RULES.md, MEMORY.md}`, `.runtime/group_fs_txn/`) | 不可变 `group_id` + 可变 `@slug`（支持原子重命名并同步更新 `threads.owner_slug`）；所有 Group 创建/更新/成员变更/记忆写与撤销均复用目录化分文件 blob 暂存日志与 `committed_group_fs_txns` 提交凭证；启动恢复严格校验 manifest 字段（含 `group_create` 的 `base_revision: 0`）、必填文件集与目标目录存在性，异常 fail-closed 抛 `GROUP_FS_TXN_RECOVERY_FAILED` 并写 `bot_inbox` 告警；在线补偿失败自动抛 `GROUP_FS_COMPENSATION_FAILED` 并纳入 `quarantinedGroups` 阻断后续写入（`GROUP_RECOVERY_QUARANTINED`） |
| **可见性与三层记忆边界** | `src/core/groups.mjs`, `src/core/memory.mjs`, `src/core/hub.mjs` | `owner_only` Group 严格隔离跨会话读写；`personal_global` Group 跨会话只读（`can_write: false`，写入拒为 `GROUP_WRITE_DENIED`），且非 owner 执行 Group 时仍对每个成员 Bot 独立执行 `assertBotReadAccess` / `isBotOwnerOrAdmin` 门控（含 `owner_only` 成员时 fail-closed 拒执行；`personal_global` 成员仅注入 `public_summary` 与群共享 `RULES.md`/`MEMORY.md`，绝不泄露 owner 私有 `SOUL.md`/`MEMORY.md`/`USER.md`）；群共享 `MEMORY.md` 完整复用围栏感知 `## User Notes` 保护、`MEMORY.conflict-*.md` 冲突副本、可信来源摘要门控及逐字节 `memory_undo` |
| **结构化团队协作（`independent` / `lead` / `debate`）** | `src/core/hub.mjs` (`#submitGroupStructuredTask`, `#advanceGroupOrchestrationInTx`) | 全部外部执行保持 `write_policy="readonly"`；Round 1 强制洁净独立会话（`is_ephemeral = 1`，不污染也不复用共享 `provider_sessions`），`passive` 成员默认不参与结构化轮次；`lead` 模式在 Round 1 专家并行完成后于同一 `BEGIN IMMEDIATE` 事务内原子推进 Round 2 组长综合；`debate` 模式按 `max_rounds`（2..4）与 `MAX_GROUP_TOTAL_RUNS = 16` 上限推进多轮交叉评议；中途取消将 `group_orchestration_state.phase` 置为 `cancelled` 杜绝后续轮次启动；Hub 重启中断未完多轮编排时统一收敛为 `INTERRUPTED` |
| **持续群聊与 `@mention` 自动接力（`pod_send`）** | `src/core/hub.mjs` (`sendGroupMessage`, `#buildIncrementalThreadDigest`), `src/core/memory.mjs` (`extractMentions`) | 同一 Group 支持多条独立 `Thread`（各线程拥有独立 `thread_messages` 与 `provider_sessions`）；围栏/行内代码感知的 `extractMentions` 支持四级路由（`mention` / `lead` / `broadcast` / `passive`）：未点名且策略为 `mention`/`passive` 时返回 `RECORDED_NO_DISPATCH` 并支持载荷绑定 `idempotency_key` 去重；用户显式 `@mention` 可唤醒 `passive` 成员；`@all` 跳过 `passive` 成员；支持 `reply_to_message_id` 同线程校验、各 Bot 独立有状态 Session 续接与增量跨成员消息摘要注入；Bot 间 `@mention` 自动接力受 `max_auto_turns`（默认 3，上限 6）与 `MAX_GROUP_TOTAL_RUNS` 硬熔断，并忽略 Bot 自身发出的 `@all`、自点名与对 `passive` 成员的点名；`RULES.md` 更新或 Group 归档时失效对应群线程的活跃 `provider_sessions`（并校正在途 `group_rules_generation`）；`system_delivery` 窗口期同时拦截 `pod_send` 与 Group `pod_submit` |

---

## 2. 新增与扩展 MCP 工具、Hook、工作台与 CLI

- **`pod_group_manage`**（仅 `model` 可见，全量受 `PreToolUse` Hook 单次票据、`args_sha256`、`_pod_tool_call_id` 保护）：`list` / `get` / `create` / `update` / `add_member` / `remove_member` / `memory_append` / `memory_forget` / `memory_revisions` / `memory_undo`
- **`pod_send`**（`['model', 'app']`，绑定 `TASK_CARD_URI`，受 `PreToolUse` Hook 与 `MUTATING_TICKET_ACTIONS` 保护）：向持久化 Group 或 Group/Bot 线程发送持续群聊/单聊消息
- **`pod_submit`** 与 **`pod_thread`**：`pod_submit` 扩展支持 `group_id`/`group_slug`、`mode`（`independent`/`single`/`lead`/`debate`）与 `max_rounds`；`pod_thread(action="create")` 扩展支持绑定 `group_id`/`group_slug` 或 `bot_id`/`bot_slug`
- **只读工作台 (`src/mcp/ui/workbench.mjs`) & CLI (`bin/agent-pod.mjs`)**：工作台只读概览新增当前会话可见的 `Bot 协作群组 (Groups)` 展示区；CLI 新增 `agent-pod.mjs groups list`。
