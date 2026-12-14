# Phase 2 代码与安全审计报告（Commit `cd08b6e`）

**Phase 3 准入结论：🔴 NO-GO**

审计基线为 `8da5f30..cd08b6e`（HEAD `cd08b6ef9658594de304f7d7bb0ce47a168fa396`）。全程只读审阅源码、差异、测试及 `docs/PHASE2_SUMMARY.md`，共识别 **3 项 P0、7 项 P1、5 项 P2**。

---

## 一、审计结论总览

| 审计维度 | 结论 | 主要风险 |
| :--- | :---: | :--- |
| Bot 注册表与文件系统隔离 | 🔴 | 会话绑定仍依赖 slug，文件系统操作缺乏竞态保护 |
| 三层记忆与冲突保护 | 🔴 | `USER.md` 授权可由 MCP 自授，`memory_undo` 可选中 `init` 清空人工记忆 |
| 跨 Bot 咨询 (`pod_bot_ask`) | 🔴 | 原始记忆可经回答/Thread/Inbox/分页泄露，预算与谱系存在竞态与绕过 |
| MCP 鉴权与工作台 | 🟡 | 票据主链完整，系统投递重入与 UI 状态切换存在缺口 |
| SQLite v5 迁移与回归 | 🟡 | 常规升级合理，缺未来版本拒绝、物理 v4 迁移验证与 `bot_id` Session 键 |
| 测试真实性 | 🔴 | 隐私咨询测试存在 `__ECHO_PREAMBLE__` 假阳性，多项边界未覆盖 |

---

## 二、P0 — 必须阻断准入

1. **P0-01：`pod_bot_ask` 可直接返回目标 Bot 的原始私有记忆**
   - `buildBotSystemPreamble()` 将完整 `SOUL.md`、授权 `USER.md` 段落及 `MEMORY.md` 拼入提示，跨 Bot 约束仅作为尾部自然语言提示（超 48 KiB 甚至会被截断），且结果写入 Thread、Inbox、任务分页出口；测试使用 `__ECHO_PREAMBLE__` 实际已把原始记忆回显到 `answer`。
   - **修复方向**：为跨 Bot 咨询建立独立的**可公开知识投影**（如 `## Public Summary` / 显式授权共享事实），默认**不向咨询提示注入**原始 `SOUL.md`、`## User Notes` 和 `USER.md` 原文；统一收口 `answer`、错误、分页、Thread 与 Inbox 隐私边界，并用真实敏感标记反测全部出口。
2. **P0-02：MCP 可自行扩大 `USER.md` 读取授权**
   - `allowed_user_sections` 目前由 MCP 创建/更新参数直接指定，普通会话可通过自建 Bot 逐一枚举读取全局 `USER.md` 敏感段落；且 `parseUserMdSections` 未处理前导空格/重复/歧义标题。
   - **修复方向**：将 `bot_id -> granted_user_sections` 授权上限外置为 `local_admin` 专属配置，MCP 只能取交集/缩减、绝不可扩大；对重复或歧义 Markdown 标题拒绝投影。
3. **P0-03：`memory_undo` 可清空整个 `MEMORY.md`，绕过人工编辑保护**
   - 指定 `revision_id` 时未排除 `operation = 'init'`（其 `prev_content = ''`），可将整份文件清空；`expected_sha256 || latestApplied.next_sha256` 允许调用方传入当前磁盘哈希绕过受管基线校验；恢复较早整文件快照可能覆写其后人工笔记。
   - **修复方向**：严格排除 `init` 与 `conflict`，默认仅允许撤销最新受管修订，**同时独立核验**受管基线与调用方 `expected_sha256`（两者不得互斥替代），且撤销时仅反向修改 `## Learned Facts` 区域、始终逐字节保留当前磁盘上的 `## User Notes`。

---

## 三、P1 — 高风险架构与一致性缺陷

1. **P1-01：重命名后可能复用错误的 Provider Session** — 为 `provider_sessions` 增加不可变 `bot_id`，按 `(thread_id, bot_id, provider)` 绑定；在修改 `provider`、`SOUL.md` 或撤销 `USER.md` 段落授权时自动失效旧 `ACTIVE` Session。
2. **P1-02：咨询谱系可由调用方自选，环路检测漏报且误报兄弟分支** — 沿真实祖先链（`parent_task_id` 向上回溯）按不可变 `bot_id` 判定环路（避免误判合法兄弟分支），同时检查请求方 `allow_cross_bot_ask` 与父任务归属一致性。
3. **P1-03：咨询审计延迟入库、预算可并发超限、幂等键未绑定谱系** — 将幂等检查、谱系校验、预算预留、子任务创建和 `RUNNING` 审计行写入**同一 SQLite 写事务**（先提交再启动 Supervisor），为 `bot_ask_audit.child_task_id` 加唯一约束并补启动恢复对账。
4. **P1-04：文件系统符号链接与 TOCTOU 窗口** — 使用 `lstat` 捕获悬空符号链接、逐级校验全部祖先目录、固定数据根并尽量用 `O_NOFOLLOW` + fd/`fstat` 验证。
5. **P1-05：SQLite 事务与磁盘写入/重命名/SOUL 更新的原子一致性** — `SOUL.md` 哈希校验移入 SQLite 事务内；增加持久化写前暂存与失败回滚/启动对账，避免“文件改了库回滚”或“目录改名成功库失败”。
6. **P1-06：可信记忆来源门控的任务级绕过** — 仅传 `source_task_id` 时也必须核验其下属 Run 均具备合法 64 位 `events_sha256`；清晰区分 `user_direct` 与可信 Run 摄取来源。
7. **P1-07：成员别名绕过重复检查，破坏 Phase 1 Session 互斥** — 在 `submit_task` 中先规范化解析所有成员为不可变 `bot_id` / 内置规范 slug 后再去重，并在同一事务内维护 `reservedTurnKeys` / `reservedLockKeys`。

---

## 四、P2 — 下一轮加固项

- **P2-01**：区分 `personal_global` Bot 的“发现/咨询”与“原文 `SOUL.md`/`MEMORY.md` 读取”权限（跨会话不得直接 `bot_get` 读私有记忆原文）。
- **P2-02**：`MEMORY.md` 校验 `## Learned Facts` 标题唯一性并忽略围栏代码块内的伪标题，结构异常时拒绝自动写入。
- **P2-03**：加固 `system_delivery` 来源绑定与持久化（不单靠内存 Map）。
- **P2-04**：`workbench.mjs` 切换上下文/收到新结果时重置 `ui_read_token`、缓存与请求代次，并从 `pod_workbench` 拆分读写 MCP 工具可见性（仅只读视图对 `app` 可见）。
- **P2-05**：`db.mjs` 拒绝高于当前支持版本的未来数据库，并补充真实物理 v4 -> v5 升级及二次打开测试。
