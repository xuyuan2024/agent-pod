# Codex Phase 3.1.1 增量复审归档（`tsk_eaea2836-f95`）

- **Task ID**: `tsk_eaea2836-f95`
- **Run ID**: `run_a72241b5-918`
- **Provider / Session**: `codex` (`01a2757e-ec63-7143-aac8-a58d3ede4860`)
- **Reviewed Range**: `f8cba33..4ff65cc` (`HEAD = 4ff65cc`, `SCHEMA_VERSION = 12`)
- **Verdict**: `🔴 NO-GO`（确认 `P1-04-R`、`P2-04`、`P2-06`、`P2-07` 与物理 `v9 -> v12` 迁移/HMAC receipt 恢复全部闭环，剩余 `P1-06-R-A`、`P1-06-R-B` 与 `P2-03` 无派发重放边界）

---

## 原文归档

# Agent Pod Phase 3.1.1 最终增量复审

**裁决：🔴 NO-GO，暂缓进入 Phase 4。**

`P1-04-R` 已闭环，`P1-06-R` 仍存在两个确定的边界缺陷。另有一项 P2 幂等响应一致性回归。未发现新增 P0。

已直接检查 `git diff f8cba33..4ff65cc`、相关源码、测试、上一轮审计及测试归档。当前 HEAD 为 `4ff65cc`，`SCHEMA_VERSION = 12`。全程只读，未修改文件，未重跑测试。

## 一、逐项闭环表

| 审查项 | 结论 | 核实结果 |
|---|---|---|
| P1-04-R 文件回滚 | 🟢 闭环 | 逐文件校验 `O_NOFOLLOW`、`fstatSync`、SHA-256、严格临时文件名及字节前缀。两类反例均断言拒绝恢复并保留现场。P3-1 已使用真实 journal blob。 |
| P1-06-R 会话游标 | 🔴 部分闭环 | v12 双重绑定、无 resume 从零重建、RULES 失效保护均已实现。但在途移除再加入及长消息截断仍有缺口。 |
| P2-03 幂等 | 🟡 部分闭环 | 已消除可变群默认轮数及目标数量对哈希的影响，查重前置。新增有效派发重试测试，但无派发请求的重试响应存在回归。 |
| P2-04 混合点名 | 🟢 闭环 | `@all @on_call` 合并派发并去重，测试断言四名成员及 `explicit_all_and_mention`。 |
| P2-06 字节预算 | 🟢 闭环 | 截断后缀与分隔符均计入预算。40 KiB Bot preamble 保留群规、同一 Session 刷新群记忆均有断言。 |
| P2-07 CommonMark | 🟢 闭环 | 覆盖空行分段、转义反引号、双反斜杠及代码跨度内部反斜杠。 |
| 测试与文档精度 | 🟡 部分闭环 | v9 物理迁移和真实 HMAC receipt 恢复已补齐。摘要文档对游标安全、溢出处理及原始输入绑定仍有过度概括。 |

## 二、阻断项

### 🔴 P1-06-R-A：在途成员移除再加入仍可污染游标

**位置：** `src/core/groups.mjs:1446–1465`、`src/core/hub.mjs:979–1009`、`src/core/hub.mjs:1937–1958`

存在以下确定状态序列：

1. Bot A 正在执行 conversation Run。
2. 移除 A，旧 Session 被标记为 `INVALIDATED`，游标被删除。
3. 在 Run 完成前重新加入 A。
4. Run 完成时，`stillMember` 再次为真，Bot generation 与 Group rules generation 均未变化。
5. Hub 将 `targetSessionStatus` 判定为 `ACTIVE`，重新写入游标。

更关键的是，`#bindProviderSession` 对已有 UUID 的普通更新只修改 `turn_count` 等字段，未确认数据库中的实际状态为 `ACTIVE`。调用方却直接将其视为有效绑定。

若这是尚未建立 Session 的首轮 Run，旧成员身份下启动的 Session 还可能被直接注册为 `ACTIVE`。

现有测试 `tests/phase3_bot_groups.test.mjs:1513–1538` 在上一轮完成后才移除再加入，未覆盖该竞态。

**整改要求：** 引入可验证的成员加入代次或等价身份标识，并以实际成功绑定的 ACTIVE Session 作为游标写入依据。补齐首轮及 resume 在途移除再加入测试。

### 🔴 P1-06-R-B：少量长消息仍可静默丢失正文

**位置：** `src/core/hub.mjs:1197–1200`、`src/core/hub.mjs:1233–1245`

每条消息先截断至 3072 字节，且丢弃 `truncated` 标志。后续溢出判断仅统计未被选中的消息。

可构造确定反例：

- 两条历史未读消息各 10 KiB，合计 20 KiB。
- 再发送一条简短触发消息。
- 两条历史消息截断后合计约 6 KiB，全部进入选中集合。
- `totalOmitted === 0`，不会生成紧凑索引。
- 游标正常推进，约 14 KiB 历史正文被静默跳过。

**整改要求：** 将单条消息截断纳入显式摘要或补偿机制，保留消息 ID、截断标记及可追踪信息，并单独测试少于 25 条但原始正文超过 16 KiB 的场景。

## 三、P2 回归及证据精度

### 🟡 P2-03：幂等查重已前置，但无派发响应不能稳定重放

- `rawCwdInput` 在调用方省略 `cwd` 时读取 `existingThread.default_cwd`，严格意义上仍包含派生输入。
- 无派发分支未持久化原始路由结果。重试时使用当前群策略重建 `routing_applied`，且 `unmatched_mentions` 回退为空数组。
- 新测试首次请求显式点名 `@fast_spec`，实际目标集合没有变化。

建议持久化无派发请求的原始路由结果，并增加目标集合真正变化的幂等回归。

---

## Phase 3.1.2 闭环整改对照

- **P1-06-R-A**：
  1. `src/core/groups.mjs` 在 `addMember` 与 `removeMember` 中使用单调递增时间戳 `Math.max(Date.now(), Number(row.updated_at || 0) + 1)`，确保同毫秒内“移除→再加入”必然生成严格递增的 `group_members.added_at` 成员代次。
  2. `src/core/hub.mjs` 在 `pod_send` 及 auto-relay 启动 Run 时于 `group_orchestration_state.state_json.run_member_added_at[runId]` 固化启动时的 `added_at`；在 `#commitRunTerminalAndParent` 核对当前 `group_members.added_at === expectedMemberAddedAt`（不匹配即判 `targetSessionStatus = 'INVALIDATED'`）。
  3. `#bindProviderSession` 改为返回实际落库状态 `{ status }`，对已有非 `ACTIVE` 记录（`INVALIDATED`/`ROTATED`）绝不再返回 `ACTIVE`；调用方仅在 `bindResult?.status === 'ACTIVE'` 时推进 `thread_member_cursors`。
  4. `tests/phase3_bot_groups.test.mjs` (`P3-4`) 补齐 **resume 在途移除再加入** 与 **首轮无历史 Session 在途移除再加入** 两项竞态回归，均断言会话保持 `INVALIDATED`、游标未写入且下轮重建完整历史。
- **P1-06-R-B**：
  1. `#buildIncrementalThreadDigest` 保留每条消息 3072 字节截断标志及原始/展示字节数，对被截断消息附带行内标记 `...[TRUNCATED: message_id=... showed X/Y bytes; inspect full message via pod_thread(...)]`，并在顶部输出显式 `[TRUNCATED UNREAD MESSAGES NOTICE: truncated_count=N ...]` 清单（列出每条被截断消息的 ID、作者与字节数）。
  2. `tests/phase3_bot_groups.test.mjs` (`P3-4`) 补齐 2 条 10 KiB 长消息（< 25 条但原始正文 20 KiB > 16 KiB）专项回归，断言顶部截断清单与行内标记均完整出现。
- **P2-03**：
  1. `rawCwdInput` 严格仅取调用方传入的 `params.cwd`（不再混入 `existingThread.default_cwd`）。
  2. `RECORDED_NO_DISPATCH` 分支持久化 settled `group_orchestration_state`（含 `routing_applied`、`unmatched_mentions`、`no_dispatch: true`），并在 `getTaskSnapshot` 隐藏内部 `no_dispatch` 编排对象以保持返回结构不变；早期查重与 `UNIQUE` 并发查重双路径均准确重放原始 `routing_applied` 与 `unmatched_mentions`。
  3. `tests/phase3_bot_groups.test.mjs` (`P3-4`) 补齐 **广播目标集合 3 -> 4 实际变化 + `max_auto_turns` 变更** 活跃重试去重，以及 **修改群 `routing_policy` 后无派发重试精确重放 `mention_no_dispatch` + `['@ghost_member_404']`** 两项回归。
