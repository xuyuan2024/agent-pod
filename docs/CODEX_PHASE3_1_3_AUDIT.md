# Codex Phase 3.1.3 签核复审归档（`tsk_8e380db9-c82`）

- **Task ID**: `tsk_8e380db9-c82`
- **Run ID**: `run_e0b4f7be-456`
- **Provider / Session**: `codex` (`01a2759c-201a-7c60-b1af-a06155130422`)
- **Reviewed Range**: `c739431..5e029a1` (`HEAD = 5e029a1`, `SCHEMA_VERSION = 13`)
- **Verdict**: `🔴 NO-GO`（确认正常运行 `membership_id`、单调时间、冻结时钟回归、16 KiB 摘要硬上限与 `P2-03` 无派发精确重放全部通过；仅剩跨版本 v12 → v13 残留 Run 恢复缺少 `run_membership_id` 时的 fail-closed 缺口）

---

## 原文归档

# Agent Pod Phase 3.1.3 最终签核复审

**最终裁决：🔴 NO-GO，暂缓准入 Phase 4。**

已直接核验 `git diff c739431..5e029a1`、相关源码、上一轮审计及归档测试输出。确认 `HEAD = 5e029a1`，`SCHEMA_VERSION = 13`。全程只读，未修改文件，未重跑测试。

## 一、逐项签核

| 审查项 | 结论 | 核验结果 |
|---|---|---|
| P1-06-R-A 成员代次 | 🟡 部分闭环 | 新建群、重新入群、首轮及自动接力均使用独立 `membership_id`，但存在跨版本恢复缺口。 |
| P1-06-R-A 时间单调性 | 🟢 通过 | 普通群更新、成员增删、记忆修改及撤销均保持 `updated_at` 单调递增。 |
| P1-06-R-A 冻结时钟回归 | 🟢 通过 | 已覆盖冻结时钟、群改名、首轮在途移除再加入，并断言代次变化、Session 失效及游标不存在。 |
| P1-06-R-B 摘要硬上限 | 🟢 通过 | 两类通知均纳入最终预算，循环降级最旧非触发消息，另有 UTF-8 截断兜底。6×10 KiB 组合测试直接断言 `<= 16384` 字节。 |
| P2-03 无派发精确重放 | 🟢 通过 | 未传 `routing_override`，默认策略变更后仍精确重放原始路由及未匹配名单。 |
| P2-03 运行中广播去重 | 🟡 断言欠缺 | 已构造目标集 3→4 的在途重试，但未断言重试返回时仍为 `RUNNING`。 |
| 测试证据 | 🟢 通过 | 归档确认 5 文件、13/13 PASS、0 失败、0 跳过、耗时 47.34 秒。 |

## 二、唯一阻断项

### 🔴 P1-06-R-A：v12 → v13 残留 Run 恢复可能绕过成员代次校验

- `src/core/hub.mjs:991–1000` 仅在 `expectedMembershipId !== null` 时比较成员代次。
- 若 v12 残留成功 Run 升至 v13 后恢复，历史编排状态缺少 `run_membership_id`，将跳过代次比较。
- **最小整改建议**：对持久化群聊 Run，缺失、空白或不匹配的预期成员代次均按 `INVALIDATED` 处理，并补充 v12 残留成功 Run 升级恢复回归。

## 三、非阻断精度问题

- `groups.mjs` 使用 `randomUUID().slice(0, 12)` 含连字符（11 hex = 44 bit），建议改用 `replace(/-/g, '').slice(0, 12)` 以严格对应 12 hex（48 bit）。
- `tests/phase3_bot_groups.test.mjs:1242–1245` 建议补充 `assert.equal(activeIdemRetryInFlight.status, 'RUNNING')`。

---

## Phase 3.1.4 闭环整改对照

- **`src/core/hub.mjs`**：持久化群聊 Run 完成态校验改为 fail-closed：`!expectedMembershipId || !stillMember.membership_id || String(stillMember.membership_id) !== String(expectedMembershipId)` 均判 `targetSessionStatus = 'INVALIDATED'`，确保 v12 → v13 跨版本残留 Run 恢复时绝不绑定为 `ACTIVE` 或写入游标。
- **`src/core/groups.mjs`**：`membership_id` 改为 `mem_${nextRev}_${randomUUID().replace(/-/g, '').slice(0, 12)}`（严格 12 位十六进制字符 / 48 bit 随机量）。
- **`tests/phase3_bot_groups.test.mjs` (`P3-4`)**：
  1. 补齐 v12 遗留格式（仅含 `run_member_added_at`、缺失 `run_membership_id`）且携带有效 HMAC 签名 supervisor receipt 的残留 `RUNNING` 群聊 Run 重启恢复测试，断言 Run 恢复为 `SUCCEEDED`、Session 严格绑定为 `INVALIDATED` 且 `thread_member_cursors` 未写入。
  2. 补齐 `assert.equal(activeIdemRetryInFlight.status, 'RUNNING')` 直接断言（配合 900ms mock 时延）。
