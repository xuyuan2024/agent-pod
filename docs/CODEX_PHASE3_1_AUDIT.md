# Codex Phase 3.1 增量复审归档（`tsk_63a772cc-28f`）

- **Task ID**: `tsk_63a772cc-28f`
- **Run ID**: `run_b93a5812-659`
- **Provider / Session**: `codex` (`01a27566-162e-77b3-a23a-c6a16cf29efc`)
- **Reviewed Range**: `95c46bc..f8cba33` (`HEAD = f8cba33d9f36bc325a4248ea65d1c1db487f2ba4`, `SCHEMA_VERSION = 11`)
- **Verdict**: `🔴 NO-GO`（6 项 P1 闭环 4 项、剩余 `P1-04-R` / `P1-06-R`；8 项 P2 闭环 4 项、剩余 `P2-03` / `P2-04` / `P2-06` / `P2-07`；物理 v9 迁移与 Debate receipt 恢复测试覆盖需补齐）

---

## 原文归档

# Phase 3.1 增量复审结论

**🔴 NO-GO — 暂不建议进入 Phase 4。**

`f8cba33` 已有效修复大部分 Phase 3 审计问题，但仍存在 **2 项 P1 阻断问题**，以及若干 P2 实现和测试覆盖缺口。当前证据不足以支持全部闭环的结论。

本次已直接核验 `95c46bc..f8cba33` 的 11 个变更文件范围、核心源码、测试断言、审计归档及测试记录。HEAD 确认为 `f8cba33d9f36bc325a4248ea65d1c1db487f2ba4`，`SCHEMA_VERSION = 11`。全程只读，未重跑测试。

## 一、P1 逐项复审

| 编号 | 结论 | 核验结果 |
|---|---|---|
| P1-01 取消竞态 | 🟢 闭环 | 先同步提交取消意图，再异步 fencing。后续推进仅接受 `phase='running'`。`hub.mjs:1192-1197,4579-4655` |
| P1-02 重启恢复顺序 | 🟢 闭环 | 编排冻结先于残留 Run 恢复，父任务优先判定 `interrupted`。`hub.mjs:602-627,1704-1714` |
| P1-03 必要阶段门控 | 🟢 闭环 | Lead、Debate 增加必要完成条件，异常收束写入错误信息。移除组长反例有明确断言。`hub.mjs:1663-1743` |
| P1-04 FS 过期日志与外来目录 | 🔴 部分闭环 | 过期已提交日志保护成立，但缺少 `group.json` 时仍可能误删外来目录。 |
| P1-05 FS 原子发布与退休 | 🟢 闭环 | staging、rename、retire、父目录同步与启动清理均已实现。`groups.mjs:94-166,483-501` |
| P1-06 消息投递游标 | 🔴 部分闭环 | 原始 T1–T4 竞态已修复，但存在会话失效后错误复用游标及预算溢出永久跳过消息的问题。 |

### 🔴 P1-04-R：部分创建目录仍可能造成不可逆数据删除

**位置：** `src/core/groups.mjs:409-441`

当未提交的 `group_create` 日志对应目录不存在 `group.json` 时，代码仅检查文件名白名单，随后执行：

```js
rmSync(newFiles.groupDir, { recursive: true, force: true });
```

可成立的反例：

1. 未提交创建事务留下正式日志。
2. 同 slug 目录存在，无对应 DB 记录，也无 `group.json`。
3. 目录内只有外来 `MEMORY.md`、`RULES.md`，内容与事务日志完全不同。
4. 文件名检查通过，恢复过程递归删除整个目录。

当前检查没有验证文件内容摘要、文件类型或部分创建文件的事务归属。宽松的 `.tmp.` 前缀也允许额外目录项通过。

尤其值得注意的是，`tests/phase3_bot_groups.test.mjs:346-355` 已构造内容为 `partial` 的 `RULES.md`，并明确断言整个目录被删除。该测试实际固化了这一行为。

P3-4 的外来目录测试（1501–1530 行）只覆盖了 DB 已有不同 slug 所有者的分支，未覆盖上述情况。

**整改要求：** 对已发布目标文件核对 journal `next_sha256`，验证普通文件类型，严格识别临时文件。无法证明归属时保留现场并拒绝自动删除。

### 🔴 P1-06-R：游标未绑定实际 Provider Session

**位置：**

- `src/core/hub.mjs:1027-1053,1104-1128,1555-1561,3731-3738`
- `src/core/groups.mjs:1145-1154,1368-1375`

当前摘要使用以下条件判断是否继续使用游标：

```js
const sameSessionGen = Boolean(
  cursorRow &&
  Number(cursorRow.session_generation) === Number(sessionGeneration || 0)
);
```

这里的 `session_generation` 来自 Bot 配置。Group 更新规则、移除成员等操作会使 Provider Session 失效，却不会同步改变 Bot 的 generation，也没有清除对应游标。

因此存在确定的状态序列：

1. Bot A 成功处理消息，游标推进至 100。
2. 修改 Group `RULES.md`，旧 Provider Session 被标记为 `INVALIDATED`。
3. 再次调用 A，此时没有可恢复的 Provider Session。
4. 摘要仍从 `rowid > 100` 开始，并过滤 A 自己的历史回复。
5. 新会话既没有旧会话上下文，也拿不到游标之前的历史消息。

此外，`hub.mjs:1110-1184` 使用 `LIMIT 25`、16 KiB 预算和最新优先装包，再以选中消息的最大 rowid 推进游标。超出预算的较早未读消息将永久落在游标之前。

这两处均超出了原 T1–T4 测试的覆盖范围。

**整改要求：**

- 将游标绑定实际 Provider Session 身份，或在没有有效 resume 时重新构建历史摘要。
- 禁止失效会话的完成结果污染新会话游标。
- 对预算溢出的未投递消息建立可追踪的补偿或摘要机制，避免静默永久跳过。

## 二、P2 逐项复审

| 编号 | 结论 | 核验结果 |
|---|---|---|
| P2-01 Bot Thread 创建 | 🟢 闭环 | `bot_id`、`bot_slug` 统一解析并执行读取权限检查。`hub.mjs:2219-2225` |
| P2-02 单聊回复 | 🟢 闭环 | 校验同线程目标消息，注入回复片段，持久化原文和回复关系。`hub.mjs:3358-3406,4118-4131` |
| P2-03 幂等与无派发终态 | 🟡 部分闭环 | 无派发状态统一，但哈希仍依赖动态配置及路由结果。 |
| P2-04 成员响应策略 | 🟡 部分闭环 | 默认面板、广播、移除组长回退已修复，混合点名仍存在遗漏。 |
| P2-05 群记忆同步 | 🟢 闭环 | mutate、undo 均将 `group.json` 纳入同一 FS 事务。`groups.mjs:1609-1638,1809-1838` |
| P2-06 独立上下文预算 | 🟡 部分闭环 | 独立预算和 resume 刷新已实现，严格字节上限及专项回归尚未闭环。 |
| P2-07 CommonMark 点名 | 🟡 部分闭环 | 多反引号及跨行案例通过，仍会跨段落错误匹配。 |
| P2-08 Inbox 代表结果 | 🟢 闭环 | Run 按轮次排序后逆序选取成功结果，Lead Round 2 有明确断言。`hub.mjs:1648,1761-1766` |

### 剩余 P2 具体问题

**P2-03 — 幂等仍受动态状态影响**

`hub.mjs:3424-3426,3496-3549`：

- 哈希包含 `effectiveMaxAutoTurns`，其默认值取自可变 Group 配置。
- `cwd` 的解析条件依赖当前是否匹配到成员。
- 当前成员解析与 Provider 可用性检查发生在幂等查询之前。

同一请求在 Group 默认 `max_auto_turns` 修改后重试，仍可能返回 `IDEMPOTENCY_CONFLICT`。

现有测试（1168–1185 行）使用 `routing_override='passive'`，添加成员前后目标集合始终为空，无法证明动态目标集合变化的回归已经被覆盖。

**P2-04 — `@all` 与显式点名组合遗漏**

`hub.mjs:3438-3448` 使用互斥的 `if ... else if`。

输入 `@all @on_call`，其中 `@on_call` 为 `response_policy='mention'`，会进入广播分支并跳过后续显式点名处理。该成员即使被明确点名也不会收到消息。

**P2-06 — 字节预算存在偏差**

`memory.mjs:1061-1067,1103-1119` 的 `capUtf8Bytes()` 先截取完整预算，再追加截断提示。最终组合还包含换行分隔符，因此实际长度可以超过声明的 32、16、48 KiB 上限。

同时，未在本次测试中找到直接验证长 Bot preamble 保留群上下文、修改群记忆后 resume 获取新版内容的专项断言。

**P2-07 — 跨段落错误吞掉真实点名**

`memory.mjs:1005-1044` 将非围栏内容整体连接后寻找等长反引号，没有以段落边界约束行内代码匹配。

例如：

~~~text
第一段 ` 未闭合

@alice 请处理

第三段 `
~~~

当前实现可能将中间独立段落的 `@alice` 一并移除。已有测试覆盖跨行代码，尚未覆盖跨段落及转义反引号。

## 三、物理迁移与测试证据

| 核验项 | 结论 |
|---|---|
| `SCHEMA_VERSION = 11` | ✅ |
| 物理 SQLite v9 fixture | ✅ |
| `task_runs.delivered_msg_rowid` 增量迁移 | ✅ |
| `thread_member_cursors` 建表 | ✅ |
| 旧 Bot、Session、Message 保留 | ✅ 有对应旧数据及关键断言 |
| 迁移后 Group 创建与 `pod_send` | ✅ |
| 迁移后二次打开 | ✅ |
| 迁移后完整 Group CRUD | ⚠️ 未完整覆盖 |
| 双 `system_delivery` 拦截 | ✅ |
| Workbench Group DOM 渲染 | ✅ VM 执行实际工作台脚本，使用模拟 DOM |
| 5 文件 13/13 PASS | ✅ 归档记录一致 |

`tests/hub_lock_and_recovery.test.mjs:1654-1809` 确实构造了物理 v9 数据库，并经 Hub 启动完成升级。

但 1782–1797 行实际执行的只有 `group_create` 和 `group_send`，二次打开后直接查询数据库。未执行 Group 更新、归档或成员变更。因此 `PHASE3_SUMMARY.md` 中“迁移后 Group CRUD 全部通过”的表述超过了现有断言范围。

另外，P3-4 的 Debate 重启测试（1418–1434 行）直接插入两个 `SUCCEEDED` Run，验证了轮次间恢复场景，未模拟残留 Run 携带有效 receipt 的实际恢复过程。

归档的 `13/13 PASS`、`Exit code 0`、耗时 `47.18s` 均与证据文件一致。本次按要求未独立复跑。

## 四、新增回归与 Phase 4 准入

本次增量静态审查**未发现新的 P0**。新增游标机制存在上述 P1 级会话生命周期一致性问题，FS 部分回滚保护仍保留 P1 级误删风险。

| 分类 | 复审结果 |
|---|---:|
| P1 完整闭环 | 4/6 |
| P1 剩余阻断 | **2** |
| P2 完整闭环 | 4/8 |
| P2 部分闭环 | 4/8 |
| v9 → v11 核心迁移 | 通过 |
| 归档自动化测试 | 13/13 PASS |

### 最小准入整改清单

1. **P1-04-R**：补齐无 `group.json`、无 DB 所有者、同名异内容文件的回滚保护和回归测试。
2. **P1-06-R**：补齐规则变更导致 Session 失效、成员移除再加入、摘要预算溢出的游标回归。
3. 补齐剩余四项 P2 的边界测试，修正迁移 CRUD 与测试覆盖文档表述。

**最终裁决：🔴 NO-GO。**

---

## Phase 3.1.1 整改闭环对照

- **P1-04-R**：`src/core/groups.mjs` 在未提交 `group_create` 回滚时，通过 `O_NOFOLLOW` + `fstatSync` 逐项核验目录内每个普通文件；目标文件必须与 journal `next_sha256` 逐字节一致，临时文件必须符合 `^(RULES\.md|MEMORY\.md|group\.json)\.tmp\.\d+\.[0-9a-f]{8}$` 且内容为对应 `next_content` 字节前缀，否则 fail-closed 抛 `GROUP_FS_ROLLBACK_FOREIGN_FILE` 并保留目录。`tests/phase3_bot_groups.test.mjs` (`P3-1` & `P3-4`) 已更新合法部分回滚夹具并新增无 DB 所有者且无 `group.json` 的同名异内容文件与非法 `.tmp` 文件反例断言。
- **P1-06-R**：`src/core/db.mjs` 升级 `SCHEMA_VERSION = 12`，为 `thread_member_cursors` 新增 `provider_session_id TEXT` 列；`src/core/hub.mjs` 仅在 `resumeSessionId` 非空且匹配 `cursorRow.provider_session_id` + `session_generation` 时复用游标并跳过自身回复，仅在 `targetSessionStatus === 'ACTIVE'` 且绑定真实 `provider_session_id` 时推进游标（彻底阻止 `INVALIDATED` 在途 Run 污染游标）；`src/core/groups.mjs` 在失效会话时同步清理对应游标；未读消息超过 25 条或 16 KiB 时，保留独立预算注入 `[OMITTED EARLIER UNREAD MESSAGES SUMMARY: ...]` 紧凑索引（含消息 ID 与预览及最早未读 ID），不再静默跳过。
- **P2-03**：`pod_send` `requestHash` 严格仅绑定调用方原始输入（`rawMaxAutoTurns`、`rawCwdInput`），并在动态解析成员与检查 Provider 之前完成幂等查重；新增活跃派发 `pod_send` 在修改 `max_auto_turns` 与成员变更后的重试去重测试。
- **P2-04**：`@all` 与显式 `@mention` 改为独立叠加而非互斥 `else if`，`@all @on_call` 返回 `routing_applied = "explicit_all_and_mention"` 并同时派发默认成员与显式点名成员。
- **P2-06**：`capUtf8Bytes` 与 `capPreambleUtf8` 先扣减截断后缀字节数，`combineBotAndGroupPreamble` 预留 `2` 字节 `\n\n` 分隔符，严格保证总长 `<= 48 KiB`；补齐 40 KiB Bot preamble 保群规断言与 resume 刷新群 `MEMORY.md` 实测。
- **P2-07**：`extractMentions` 按空行切分 CommonMark 段落并正确处理代码外 `\`` / `\\` 转义与代码内字面 `\`；补齐跨段落未闭合反引号与转义反引号断言。
- **测试与文档精度**：`T12` Part C4 物理 `v9 -> v12` 迁移补全 `group_create` / `group_add_member` / `group_update` / `group_memory_append` / `pod_send` / `group_remove_member` 与二次打开后 `group_get`；`P3-4` `P1-02A` Debate 重启恢复改为写入真实 HMAC 签名 supervisor receipt + events JSONL 实测残留 `RUNNING` Round 1 恢复后父任务仍收束为 `INTERRUPTED`。
