# Codex Phase 3.1.2 签核复审归档（`tsk_10a98717-033`）

- **Task ID**: `tsk_10a98717-033`
- **Run ID**: `run_a705e762-ef4`
- **Provider / Session**: `codex` (`01a2758d-133f-7b43-8284-8c7bc9f324d8`)
- **Reviewed Range**: `4ff65cc..c739431` (`HEAD = c739431`, `SCHEMA_VERSION = 12`)
- **Verdict**: `🔴 NO-GO`（确认 `P2-03` 与长消息静默截断签核关闭；仅剩普通 `group_update` 覆写 `groups.updated_at` 导致的时钟冻结/回拨 `added_at` 重复边界及 `truncatedNoticeBlock` 纳入 `16 KiB` 硬上限）

---

## 原文归档

# Agent Pod Phase 3.1.2 最终签核复审

**最终裁决：🔴 NO-GO，暂缓进入 Phase 4。**

已直接核验 `git diff 4ff65cc..c739431`、相关源码、测试断言、上一轮评审及归档测试输出。三项整改的主体实现均已落地，但仍有一项 P1 成员代次可靠性缺陷，以及一项摘要预算边界问题。

## 一、逐项签核

| 审查项 | 结论 | 核验结果 |
|---|---|---|
| P1-06-R-A 成员代次 | 🔴 部分闭环 | 首轮与 auto-relay 均固化 `added_at`，终态核验代次。但其他群更新路径仍可破坏代次单调性。 |
| P1-06-R-A Session 绑定 | 🟢 闭环 | `#bindProviderSession` 返回实际状态，已有非 `ACTIVE` 行不会被误判为有效，仅实际 `ACTIVE` 时推进游标。 |
| P1-06-R-A 竞态测试 | 🟢 已补齐 | resume 与首轮无历史 Session 两种移除再加入场景均断言 `INVALIDATED` 且游标不存在。 |
| P1-06-R-B 长消息截断 | 🟢 核心闭环 | 顶部清单、逐条行内标记、消息 ID 与展示/原始字节数均已实现，两个长消息的专项回归已补齐。 |
| P2-03 幂等与无派发重放 | 🟢 闭环 | `rawCwdInput` 排除线程默认值，settled 状态持久化完整路由元数据，早期与 `UNIQUE` 冲突路径均读取原始结果。 |
| 文档与测试精度 | 🟡 部分闭环 | 测试统计准确，成员代次单调性及部分回归覆盖描述仍需收紧。 |

## 二、阻断项

### 🔴 P1-06-R-A：成员代次仍可能重复

`addMember` 和 `removeMember` 采用了 `Math.max(Date.now(), Number(row.updated_at || 0) + 1)`，但普通 `group_update`、群记忆更新及撤销仍直接使用 `Date.now()` 覆写 `groups.updated_at`，在时钟冻结或回拨下可导致 `added_at` 重复。

**最小整改建议**：统一所有 `groups.updated_at` 写入路径的单调性，或使用独立且不可重复的成员代次。补充固定时钟下穿插普通群更新的首轮竞态回归。

## 三、其他发现

- **P1-06-R-B**：`truncatedNoticeBlock` 是在按 `16384` 装包之后追加，建议纳入最终字节预算并断言 `Buffer.byteLength(digest.text, 'utf8') <= 16384`。
- **测试与文档精度**：补充运行中广播重试去重及不带 `routing_override` 的无派发重试测试，收紧文档描述。

---

## Phase 3.1.3 闭环整改对照

- **P1-06-R-A（彻底脱离墙钟的独立 `membership_id`）**：
  1. `src/core/db.mjs` 升级至 `SCHEMA_VERSION = 13`，为 `group_members` 新增 `membership_id TEXT NOT NULL DEFAULT ''` 列并迁移回填历史行（`'mem_legacy_' || group_id || '_' || bot_id`）。
  2. `src/core/groups.mjs` 在 `createGroup` 与 `addMember` 写入 `mem_${nextRev}_${randomUUID().slice(0, 12)}`（结合严格递增 `groups.revision` 与 48-bit CSPRNG 随机串，在时钟冻结、时钟回拨及穿插任意 `group_update`/`memory_append`/`memory_undo` 时均数学不可重复），并统一所有 `groups.updated_at` 写入路径保持单调不倒退。
  3. `src/core/hub.mjs` 在 `pod_send` 与 auto-relay 启动 Run 时于 `group_orchestration_state.state_json.run_membership_id[runId]` 固化 `membership_id`，完成态核验 `stillMember.membership_id === expectedMembershipId`。
  4. `tests/phase3_bot_groups.test.mjs` (`P3-4`) 补齐 **冻结 `Date.now()` + 穿插 `group_update(display_name)` + 首轮在途移除再加入** 完整反例回归。
- **P1-06-R-B（含 `truncatedNoticeBlock` 在内的严格 `<= 16384` 字节硬上限）**：
  1. `#buildIncrementalThreadDigest` 将 `omittedSummaryBlock`（上限 `25%`）与 `truncatedNoticeBlock`（上限 `15%`）纳入总装配字节预算；若总长超 `maxBytes`，循环将最旧的非触发消息降级至 `omittedSummaryBlock` 并重算通知块，确保最终 `Buffer.byteLength(digest.text, 'utf8') <= maxBytes`（硬上限 `16384` 字节）。
  2. `P3-4` 补齐 6 条 10 KiB 未读消息（`60 KiB`）同时触发省略索引与截断清单的测试，直接断言提取出的 digest 字节数 `<= 16384`。
- **P2-03 测试补充与文档精度**：
  1. `P3-4` 补齐 **运行中（`status='RUNNING'`）广播目标集 `3 -> 4` 变更** 的在途重试去重，以及 **不带 `routing_override`** 时修改群默认 `routing_policy`（`mention -> broadcast`）后的无派发精确重放（`mention_no_dispatch` + `['@ghost_member_404']`）。
  2. 更新 `docs/PHASE3_SUMMARY.md` 至 `SCHEMA_VERSION = 13`，每一项表述与源码和断言一一对齐。
