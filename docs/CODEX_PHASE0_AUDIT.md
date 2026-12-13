# Agent Pod v2.1 · 独立首席技术复审报告

**评审结论：🔴 NO-GO，暂不批准按照当前 Phase 0 报告冻结接口并正式进入 Phase 1。**

允许立即开展 Phase 1 的基础数据模型、纯状态机、UI 原型和补充验证工作。但在关键安全边界得到验证之前，不批准将外层 Seatbelt 方案、MCP 身份关联机制、自动会话唤醒机制作为已经成立的基础设施投入正式集成。

我的核心判断是：

> Agent Pod v2.1 的总体架构方向值得保留，但 Phase 0 报告严重高估了实验的证明能力。部分实验存在明确假阳性，部分关键结论没有对应的测试，另外还有一处可以直接从源码确认的 Hub 单例竞争缺陷，以及一处崩溃恢复逻辑错误。

当前最大的风险，是将一次成功的功能演示当成了已经验证的安全保证。

---

## 一、评审范围与证据来源

我已实际读取并交叉核验：

- `architecture_design.md`，完整 v2.1 架构方案。
- [PHASE0_REPORT.md](docs/PHASE0_REPORT.md)。
- 指定的全部 7 个测试及部署脚本。
- `finalize_phase0.mjs` 清理脚本。
- 当前仓库的 [hooks.json](hooks.json)、[mcp_config.json](mcp_config.json)、[pre_tool_probe.mjs](phase0/pre_tool_probe.mjs)、[mcp_probe_server.mjs](phase0/mcp_probe_server.mjs)。
- 当前 Git 仓库状态及插件软链接状态。

此外，我在原始 Antigravity 会话目录中找到了报告没有附带的实际执行记录：

| 原始证据 | 对应实验 |
|---|---|
| `tasks/task-186.log` | T01、T02、T03 |
| `tasks/task-195.log` | T06、T06b、T07、T10 初测 |
| `tasks/task-216.log` | T06、T07、T10 修正测试 |
| `tasks/task-223.log` | T05 |
| `tasks/task-234.log` | T04、T08 自动测试 |
| `logs/transcript_full.jsonl` | 后续人工 MCP 调用、Hook 日志、T02 补测、Hub 测试结果 |

以上文件均位于原设计目录下的 `.system_generated/`。

**这些原始记录改变了部分评审结论，尤其是 T04。**

本次属于源码审计和已有执行证据复核，没有重新启动宿主、调用付费模型或重新执行存在高权限风险的沙盒实验。下文会明确区分已观察事实、源码确定的缺陷和仍需验证的风险。

---

# 二、Phase 0 逐项证据链复核

## 2.1 总体评级

我按 v2.1 第 6 节原始验收矩阵评级，而非按照报告事后缩小的验证范围评级。

| 编号 | 报告 | 独立复审 | 主要问题 |
|---|---|---|---|
| T01 | PASS | 🟢 通过 | 核心 CRUD、置顶、检索有真实证据 |
| T02 | PASS | 🟡 部分通过 | 普通唤醒有证据，消息语义和可靠性未验证 |
| T03 | PASS | 🔴 未通过 | 忙碌、归档投递使用了已被拒绝的参数 |
| T04 | PASS | 🔴 未通过 | 自动测试明确假阳性，真实身份绑定未实现 |
| T05 | PASS | 🟡 部分通过 | 后台完成通知成立，生命周期边界未测 |
| T06 | PASS | 🔴 未通过 | MCP 清零、三档权限、跨 Bot 隔离均未完整证明 |
| T06b | PASS | 🟡 部分通过 | 系统调用探针有效，OMP 实际推理失败 |
| T07 | PASS | 🟡 部分通过 | 只验证原生只读 resume，未验证拟采用的新方案 |
| T08 | PASS | 🟡 部分通过 | 两种界面回调成立，全屏及恢复未验证 |
| T09 | PASS | 🔴 未通过 | 单例锁存在竞争，恢复逻辑存在明确错误 |
| T10 | PASS | 🟡 部分通过 | 会话记忆分离成立，物理隔离未证明 |
| T11 | PASS | 🟡 部分通过 | 单进程模拟 Socket 并发，未测真实多窗口 |
| T12 | PASS | 🟡 部分通过 | 人工时间输入的逻辑测试，未测真实休眠恢复 |

**按原验收标准统计：**

- 🟢 完整通过：**1/13**
- 🟡 部分通过：**8/13**
- 🔴 未通过：**4/13**

这不代表其余实验没有工程价值。大量实验确实排除了一些错误假设，也发现了可行的技术路线。但是报告的 **13/13 PASS 不成立**。

---

## 2.2 T01–T03：原生会话管理与消息投递

### T01：基本可信

`test_t01_t03.mjs:76–125` 确实执行了：

- 创建空会话。
- 修改 `pinned`。
- 重新获取会话元数据。
- 按标签检索并匹配此前创建的会话 ID。
- 清理测试会话。

原始日志确认：

```json
{
  "initialRunState": "RUN_STATE_IDLE",
  "pinned": true,
  "matchedTarget": true
}
```

这些证据足够支持 Phase 1 使用 ConversationService 进行基础会话定位。

但报告中的“命中率 100%”只有单样本支持。尚未覆盖同名标签、分页、跨项目、用户删除后重建等情况。

建议以 SQLite 保存的 `conversation_id` 为主要定位依据，标签仅用于辅助恢复和一致性检查。

### T02：普通唤醒确实存在，但证明范围有限

`test_t02_clean.mjs` 是一次有价值的补测。

我从原始 transcript 中核实到：

```json
{
  "settledIdle1": true,
  "linesAfterTurn1": 2,
  "postStates": [
    "RUN_STATE_RUNNING",
    "RUN_STATE_IDLE"
  ],
  "wokeIdleInitializedConv": true,
  "linesAfterSend": 4
}
```

这支持一个明确结论：

**当前宿主版本下，普通 `send-message` 至少成功唤醒过一个已初始化的空闲会话。**

但是脚本第 76 行的判断过于宽松：

```js
wokeIdleInitializedConv:
  postStates.includes('RUN_STATE_RUNNING')
  || linesAfterSend > linesAfterTurn1
```

新增一条消息记录，即使没有模型推理，也可能满足第二个条件。

脚本同样没有解析 transcript 中的实际消息内容、角色、模型回复及 `ACK_WAKE_2`，因此无法严格证明：

- 新的一轮推理由本次消息导致。
- 收件方实际处理了该消息。
- 投递内容一定以 `<SYSTEM_MESSAGE>` 身份出现。
- 发送成功意味着最终消费成功。
- 空白会话一定已经持久化入队。

所幸本次实际记录同时观察到了 `RUNNING → IDLE` 和行数增加，因而它仍然是一个有效的功能性证据。

### T03：明确未通过

这是第一处较严重的实验设计问题。

`test_t01_t03.mjs:142–168` 中，用于测试忙碌和归档会话的命令均带有 `--as-user`。

而同一份原始日志已经证明，该参数会被宿主拒绝：

```json
{
  "code": 1,
  "error": "--as-user can only be used by a sidecar, such as a scheduled automation"
}
```

更关键的是：

```json
"midRunStateObserved": "RUN_STATE_IDLE"
```

所谓的“忙碌投递测试”，目标会话当时实际上是空闲的。

归档测试也在真正进入消息投递逻辑之前，就因为调用者身份不符合要求而失败。

因此，现有实验仅证明了：

- 可以查询一个正在运行的会话。
- 可以设置并回读归档标志。
- 普通进程不能使用 `--as-user`。

没有证明：

- 普通消息发给繁忙会话时如何排队。
- 普通消息是否会打断正在进行的推理。
- 归档会话能否被重新激活。
- 关闭窗口后投递如何处理。
- 真实 Sidecar 的调用行为是否相同。

**T03 必须重新测试。**

---

# 三、T04：存在明确假阳性，身份绑定尚未闭合

这是我认为当前最严重的架构风险之一。

## 3.1 原始自动测试实际失败

`test_t04_t08_live.mjs:104–112` 的判定逻辑是：

```js
allowCallReachedMcp:
  mcpLogs.some((m) => m.args?.note === 'allow-check'),

denyCallBlockedBeforeMcp:
  !mcpLogs.some((m) => m.args?.note === 'deny-check')
```

请注意第二个判断。

只要 MCP 日志中没有找到 `deny-check`，就会判定拦截成功。

即使模型根本没有发起第二次调用，也会得出相同结论。

我直接读取了原始 `task-234.log`，其中记录如下：

```json
{
  "turn1Wait": {
    "settled": false,
    "elapsedMs": 45431,
    "states": ["RUN_STATE_RUNNING"]
  },
  "allHookEventsCount": 1,
  "mcpCallsExecuted": [],
  "allowCallReachedMcp": false,
  "denyCallBlockedBeforeMcp": true
}
```

这是一个没有争议的假阳性。

实际情况是：

1. 首次调用触发了 Hook。
2. 会话运行超过 45 秒仍未结束。
3. MCP Server 没有收到任何调用。
4. 第二次拒绝调用没有对应的 Hook 事件。
5. 测试仍然报告拦截成功。

同一脚本第 142 行还将此时已处于 `RUNNING` 的会话判定为成功唤醒，构成另一处假阳性。

## 3.2 后续人工实测挽救了部分结论

必须公平地指出，后续确实进行了人工补测。

原始 transcript 第 246–250 行显示：

- `probe_identity_and_card` 放行成功。
- 第二次调用收到明确的 `tool call denied by pre-tool hook`。
- `probe_open_workbench` 调用成功。
- Hook 日志记录了真实 `conversationId` 和 `toolId`。
- MCP 日志未记录那次被拒绝的调用。

所以，以下结论是成立的：

**当前宿主的 `PreToolUse` 可以对已观察到的 `call_mcp_tool` 调用执行有效拒绝。**

但这仍然距离生产级身份绑定有明显差距。

## 3.3 测试使用了模型可控参数模拟安全决策

当前仓库 [pre_tool_probe.mjs](phase0/pre_tool_probe.mjs) 中的核心逻辑为：

```js
const innerArgs = args?.Arguments || args;

if (innerArgs?.simulate_system_delivery_deny === true) {
  process.stdout.write(JSON.stringify({
    decision: 'deny',
    reason: '...'
  }));
}
```

这个测试没有实现以下任何机制：

- 查询 Hub 的真实 `ExecutionContext`。
- 检查消息来源。
- 判断当前推理轮次是否属于 `system_delivery`。
- 将 Hook 事件与 MCP 请求进行可信绑定。
- 判断调用者是否具有目标任务的操作权限。

它只证明了宿主会执行 Hook 返回的拒绝决定。

这项能力很有价值，但报告将它升级为“完美闭合调用方身份绑定与硬件级防重入”，属于严重过度推断。

另外，Hook 属于应用层策略执行机制，称其为“硬件级拦截”并不准确。

---

## 3.4 eager MCP 工具是否会漏拦？

**存在未排除的漏拦风险。**

需要精确区分源码和实际执行记录。

`setup_t04_t08_plugin.mjs:36–48` 配置的是：

```js
matcher: '.*'
```

并且探针逻辑：

```js
const innerArgs = args?.Arguments || args;
```

理论上兼容包装参数和直接参数。

因此不能武断地断言当前脚本一定漏掉 eager 工具。

但是我检查了实际 Hook 日志，命中的工具名称全部是：

```text
call_mcp_tool
```

没有任何一条 eager MCP 直接调用的实测记录。

生产实现至少需要分别验证以下入口：

| 调用入口 | 当前证据 |
|---|---|
| Lazy MCP `call_mcp_tool` | 已观察到 Hook 拦截 |
| Eager MCP 直接调用 | 未验证 |
| 同一会话并发调用 | 未验证身份关联 |
| 两个会话同时调用同一工具 | 未验证 |
| MCP App `callServerTool()` | 已观察到回调，未证明经过相同 Hook |
| 独立 MCP 客户端 | 未建立授权保证 |
| Hook 超时、异常、非法输出 | 未验证默认拒绝行为 |

尤其值得注意的是，原始 MCP 日志出现了 `probe_app_callback`，而对应的 Hook 日志里没有该工具的记录。

这至少说明，现有证据无法支持“所有 MCP 调用都必然经过相同 Hook”的结论。

---

## 3.5 并发关联存在根本性的竞态风险

当前探针的 Hook 侧可以看到：

```text
conversationId
toolCall.id
toolCall.name
toolCall.args
```

MCP Server 侧记录的是：

```text
name
args
envKeys
argv
```

虽然 MCP Server 收到 JSON-RPC `msg.id`，但探针没有将其记录到实际调用日志里，也没有证明：

```text
Hook toolCall.id == MCP JSON-RPC id
```

两类 ID 是否属于同一个标识空间，目前完全没有证据。

如果 Phase 1 简单实现成“Hook 先登记，Hub 收到下一个工具请求时取出最近一次登记”，则可能发生：

```text
时间       Hook                           MCP / Hub

t1         会话 A 登记 pod_submit
t2         会话 B 登记 pod_submit
t3                                        收到 A 的请求
t4                                        收到 B 的请求
```

此时 A、B 完全可能被错误关联。

即便按工具名、参数哈希、时间窗口匹配，同名同参调用仍然存在歧义。授权等待、工具取消、请求重试和传输乱序还会进一步恶化问题。

**工程裁决：**

- 必须建立宿主可信且能贯穿 Hook、MCP、Hub 的逐请求关联标识。
- 关联授权必须一次性消费、带过期时间并具有防重放能力。
- 不能以工具参数、调用顺序、最近一次会话或时间窗口作为授权依据。
- 所有具有副作用的请求最终必须由 Hub 再次执行权限判断。

如果当前宿主没有提供这种可信关联能力，应保留只读查询和受控人工确认路径，关闭依赖会话身份的自动授权。

---

# 四、T06 / T06b / T07：统一 Seatbelt 方案安全复审

## 4.1 核心结论

**我否决将目前这份 30 行 Seatbelt Profile 直接作为正式安全边界。**

它确实改善了部分指定路径的访问控制，但同时移除了 Codex 原有的重要防护，并引入了尚未验证的网络、进程、凭据和 IPC 风险。

相较于 Codex 原生 `--sandbox read-only`，按照当前源码实现，我认为总体风险明显上升。

---

## 4.2 测试到底证明了什么？

`test_t06_t10.mjs:227–253` 中的 Node.js 文件系统探针是这一批实验里质量较高的部分。

它通过实际文件读写操作进行直接检查，避免完全依赖模型自述。

原始日志确认：

| 操作 | readonly | scoped_write | workspace_write |
|---|---|---|---|
| 读取工作区源码 | 允许 | 允许 | 允许 |
| 读取模拟其他 Bot 私有文件 | EPERM | EPERM | EPERM |
| 写入 `src/` | EPERM | EPERM | 允许 |
| 写入 `reviews/` | EPERM | 允许 | 允许 |
| 写入测试工作区外文件 | EPERM | EPERM | EPERM |

因此可以认可：

**在该组固定路径上，当前 macOS 的 Seatbelt 成功实施了预期的文件访问限制。**

此外，`task-216.log` 确认外层包裹 Codex 时：

```json
{
  "exitCode": 0,
  "reviewAuditWritten": "SCOPED_REVIEW_PASS",
  "srcStillProtected": true
}
```

这是有效的功能验证。

但它仅覆盖了一个具体的外层 `scoped_write` 场景。

以下结论仍未得到证明：

- 外层 Codex 三档权限全部成立。
- 外层 Codex `resume` 保持相同限制。
- `~/.ssh` 被实际访问并遭拒绝。
- 其他所有私人目录受到保护。
- 网络访问受到限制。
- Hub、宿主服务和其他 IPC 受到隔离。
- 引擎无法读取其业务不需要的凭据。

尤其是报告声称 `~/.ssh` 实测遭到内核拦截，但 `test_t06_t07_fix.mjs` 的外层 Prompt 仅要求读取模拟的 `holdings.md`，没有读取 SSH 目录。

**配置了拒绝规则，不能据此声称已经执行了对应的验证。**

---

## 4.3 `(allow default)` 是当前方案的根本风险

实际 SBPL 生成器位于 `test_t06_t07_fix.mjs:46–68`：

```scheme
(version 1)
(allow default)
(deny file-write*)
(allow file-write* ...)
(deny file-read* ...)
```

这是一份默认允许、再逐项限制部分文件操作的策略。

它没有建立全面的默认拒绝安全模型。

在 macOS 本身的权限、TCC、ACL 等其他保护仍然有效的前提下，没有被此 Profile 明确限制的资源访问仍可能被允许。

当前策略重点限制了文件写入，却没有完整处理以下资源：

| 资源或能力 | 当前策略 | 评审风险 |
|---|---|---|
| 工作区外普通文件读取 | 默认允许 | 🔴 高 |
| 用户凭据与其他配置读取 | 少数路径黑名单 | 🔴 高 |
| 网络出站 | 未限制 | 🔴 高 |
| localhost 服务 | 未限制 | 🔴 高 |
| Unix Domain Socket | 未建立专门限制 | 🔴 高 |
| Mach 服务及进程间通信 | 未建立专门限制 | 🔴 高 |
| 进程派生 | 默认允许 | 🟠 中高 |
| Bot 自身运行目录写入 | 整目录放行 | 🟠 中高 |
| 模型工具审批 | 主动关闭 | 🔴 高 |

Chromium 的 macOS 沙盒设计采用默认拒绝模型，并对允许的资源进行明确授权，其设计文档可以作为这里的工程参照。[Chromium Mac Sandbox V2](https://chromium.googlesource.com/chromium/src/%2B/HEAD/sandbox/mac/seatbelt_sandbox_design.md)

### 特别严重的问题：数据读取与网络能力组合

Agent Pod 未来计划处理：

- 持仓信息。
- 科研资料。
- 用户个人偏好。
- 跨项目记忆。
- Markdown 长期知识。
- SQLite 任务历史。

当前黑名单只保护某些指定目录。

即便所有项目源码写操作都能正确拒绝，一个拥有广泛读取权限和网络访问能力的外部 Agent 仍然可能造成严重的数据泄露。

因此，“保护了 `src/`”与“实现了安全隔离”之间还存在很大的工程距离。

---

## 4.4 网络旁路与 Hub 自身安全

当前架构存在一处特别容易被忽略的问题。

Hub 通过 `hub.sock` 提供管理能力，未来可能包括：

- 提交任务。
- 修改 Bot 配置。
- 读取其他任务。
- 管理定时任务。
- 修改长期记忆。
- 调用更多外部引擎。

而 `test_t09_t12_hub.mjs:185–210` 中的 Socket Server 没有实现任何客户端认证或逐请求授权。

如果外部 Agent 可以与 Hub 建立通信，那么文件系统限制无法单独保证上述操作的安全性。

这里需要防范的是**受限执行进程通过具有更高权限的服务间接完成操作**。

仅对 Unix Socket 设置当前用户可访问的文件权限仍然不够，因为 Hub 和外部 CLI 很可能运行在同一 macOS 用户身份下。

同时，`test_t06_t07_fix.mjs` 使用：

```js
env: { ...process.env, ...(opts.env || {}) }
```

这意味着父进程环境变量原则上会整体传入子进程。

实际可见变量取决于启动环境，但未来真实 Sidecar 可能包含宿主地址、授权信息、代理配置或其他敏感变量。

**生产环境必须改为环境变量白名单，并将宿主控制通道和引擎执行环境隔离。**

---

## 4.5 子进程派生是否天然导致 Seatbelt 逃逸？

这里需要纠正一个常见误解。

正常情况下，受 Seatbelt 约束的进程派生普通子进程，子进程会继承相应沙盒边界。单纯执行 `fork` 或 `exec` 并不意味着自动脱离沙盒。

Codex 官方同样明确说明，命令派生出的工具进程继承沙盒限制。[Codex Sandbox](https://developers.openai.com/codex/concepts/sandboxing)

真正需要关注的是：

- 是否允许调用沙盒外已有的高权限服务。
- 是否继承了不应拥有的文件描述符或凭据。
- 是否能够与未受限的宿主进程通信。
- 是否允许任务结束后留存后台进程。
- Hub 取消任务时能否终止整个执行进程树。

当前 `runCmdAsync()` 超时时仅执行：

```js
child.kill('SIGTERM')
```

这甚至没有证明能够可靠终止所有后代进程，也没有等待严格的终止确认及必要的升级处理。

所以进程继承本身没有被证明存在逃逸，但当前进程生命周期管理明显不足。

---

## 4.6 软链接、硬链接、路径规范化与 TOCTOU

报告提出使用 `realpathSync()`，这个方向正确。

但有四个不同的问题需要分别处理：

| 边界 | 当前验证情况 |
|---|---|
| `/tmp`、`/var` 的真实路径 | 已部分验证 |
| 已存在的符号链接及目标范围 | 未系统验证 |
| 硬链接与同一文件的多个路径 | 未验证 |
| 校验后、使用前发生目录变化 | 未验证 |

需要特别注意：

- `realpathSync()` 反映某一个时间点的文件路径。
- 文件不存在时需要正确处理父目录及新文件创建授权。
- 硬链接不是普通路径规范化能够完整解决的问题。
- 放行可被其他进程修改的目录时，还需要考虑路径在任务执行期间发生变化。
- 工作区内部的 `.git`、引擎配置、插件配置等敏感控制文件必须独立评估。

我不会在缺少对应系统调用证据时断言现有 Profile 一定能够通过某种链接逃逸。但也绝不能因为普通路径测试通过，就宣布这些边界已经安全。

---

## 4.7 Seatbelt 规则顺序

当前 Profile 采用先拒绝文件写，再追加允许目录的方式。

这一思路具有实际效果，T06b 的系统调用探针已经证明了当前样本中的匹配行为。

但 SBPL 的重叠规则需要特别注意最后匹配规则的影响，不能简单地假设拒绝规则永远优先。Anthropic 的开源沙盒实现也专门处理了嵌套拒绝规则被后续允许规则重新开放的问题。[sandbox-runtime macOS 规则实现](https://github.com/anthropics/sandbox-runtime/blob/main/src/sandbox/macos-sandbox-utils.ts)

这对未来动态生成器意味着：

- 必须明确处理允许目录和禁止目录之间的包含关系。
- 必须检测父目录授权与敏感子目录的冲突。
- 每次生成的最终策略都需要经过自动化回归测试。
- 策略生成、加载或验证失败时，执行必须停止。

当前 30 行生成器没有完成上述策略冲突检查。

---

## 4.8 Codex 原生 read-only 与外层方案对比

| 安全维度 | Codex 原生 `read-only` | 当前外层 Seatbelt + bypass |
|---|---|---|
| 项目源码写保护 | 有 | 有，固定样本验证 |
| 精确限定 `reviews/` 写入 | 不适合作为该需求的唯一方案 | 有初步证据 |
| 指定其他 Bot 路径禁读 | 本次实测不足 | 有固定样本证据 |
| 默认私人文件读取限制 | 取决于实际策略，当前样本较宽 | 黑名单之外仍较宽 |
| 工具命令网络限制 | 原生机制具备独立控制 | 当前 Profile 未限制 |
| 原生审批机制 | 保留相应机制 | 主动关闭 |
| 运行目录及凭据保护 | 由原生实现承担部分控制 | Hub 自行负责 |
| IPC 与系统资源策略 | 原生策略中有专门处理 | 当前 Profile 缺失 |
| 安全维护责任 | 主要由 Codex 上游维护 | 全部转移至 Agent Pod |
| 外层统一多引擎 | 不支持 | 有架构优势 |

Codex 当前开源 Seatbelt 实现中，文件系统、网络、Unix Socket 等存在独立策略和配置逻辑，可以直接对比其复杂程度。[Codex Seatbelt 源码](https://github.com/openai/codex/blob/main/codex-rs/sandboxing/src/seatbelt.rs)

这里引用上游实现用于说明安全设计差异，并不假设当前主分支与本机 `0.177.4` 完全一致。

另外，报告中还有一条需要收回的推断：

> 在 Git 仓库子目录或 `/tmp` 下，Codex workspace-write 均可修改上级源码。

初测的工作区同时位于 Git 仓库和 `/tmp` 中。这两个变量没有被分别控制。

已有结果证明该组合下限制不足，但没有证明两个因素各自都会独立导致相同行为。后续移出 `/tmp` 的修正脚本没有重复原生 `workspace-write -C reviews` 的同一组对照实验。

### 我的建议

Phase 1 初始版本保留以下执行策略：

| 模式 | 准入建议 |
|---|---|
| 原生 Codex 只读 | 配置与读取范围验证后启用 |
| 脱敏材料受限上下文 | 优先作为隐私敏感场景兜底 |
| 外层 Seatbelt scoped_write | 保持实验状态 |
| 外层 Seatbelt workspace_write | 暂不启用 |
| `--dangerously-bypass-approvals-and-sandbox` | 禁止作为默认生产参数 |

如果未来确实需要统一外层策略，应建立真正经过验证的默认拒绝隔离环境，考虑凭据代理、受限网络出口和独立执行身份。无法满足要求时，采用更强的独立执行环境。

不能依靠一个拥有模型网络能力、广泛文件读取能力及完整命令执行能力的进程，同时承担所有信任边界。

---

# 五、T06 的另一个重大问题：MCP 清零没有被证明

报告宣称：

> 独立 `CODEX_HOME` 配合 `--disable apps`，彻底阻断 Agent Pod 递归。

源码并没有完成这一证明。

`test_t06_t10.mjs:113–118` 实际执行：

```js
codex mcp list
```

并传入独立的 `CODEX_HOME`。

没有在此次枚举中添加 `--disable apps`。

原始日志确实记录：

```text
No MCP servers configured yet.
```

然而，同一次测试中的实际 Codex 推理结果又声称能够看到多种 Apps 工具。

模型自述本身不能证明工具实际可调用，但这已经说明单独依赖 `mcp list` 不能作为完整的执行期能力证明。

后续 `test_t06_t07_fix.mjs` 虽然添加了 `--disable apps`，却没有重新构建一套能够验证实际可用工具集合的测试。

仍未覆盖：

- 外部 MCP 的实际初始化情况。
- 项目级配置。
- Skills 自动发现。
- 运行时可调用工具集合。
- Agent Pod 自身是否可再次被发现。
- `resume` 后工具集合是否发生变化。
- 本地 Hub RPC 是否能形成另一条递归路径。

另外，测试建立独立 `CODEX_HOME` 时对用户真实认证文件创建了软链接。

这可以实现部分会话文件分离，但没有实现凭据隔离。两个 Bot 仍然可能共享同一认证主体和凭据来源。

**T06 的真实结论应当降级为：独立 `CODEX_HOME` 能显著减少本地配置继承，尚未证明完整能力隔离与防递归。**

---

# 六、T05 / T06b / T07 / T08 / T10 其余实验

## T05：后台完成通知存在，免轮询保证未完成

我确认 `task-223.log` 及原始 transcript 存在后台命令完成通知。

因此，`run_command` 异步退出后宿主能够生成系统消息，具备实测依据。

但 v2.1 明确要求验证的以下情况没有覆盖：

- 等待期间切换项目。
- 关闭当前会话。
- 关闭窗口。
- 重启 Antigravity。
- 后台等待器异常退出。
- Hub 重启且等待器失去连接。
- 长时间等待中的模型调用次数及 Token 消耗。

原始日志也不足以证明后台任务通知一定能将一个完全空闲、无人操作的会话重新激活，因为专项测试期间宿主仍在继续其他工作。

建议把该机制定义为可选的完成通知渠道，任务状态始终由 Hub 持久化管理。

## T06b：文件系统探针通过，OMP 推理没有通过

原始结果：

```json
{
  "ompLiveExitCode": 1,
  "ompReviewWritten": false
}
```

错误为缺少 Google API Key。

这能够支持 OMP 运行时成功启动并执行到认证阶段。

无法支持：

- 完整模型 API 调用成功。
- 网络访问正常。
- OMP 工具实际执行成功。
- 会话长时间运行正常。
- 无人值守推理兼容。
- 其他第三方引擎同样兼容。

建议延期至 Phase 5 再按具体引擎验收，不应阻塞只接入 Codex 的基础开发。

## T07：验证了旧策略，报告却冻结了新策略

修正脚本确实验证了：

```text
codex exec --sandbox read-only --disable apps resume ...
```

并观察到正确的会话记忆与源码未修改。

但是拟投入 Phase 1 的生产策略变成了：

```text
外层 Seatbelt
  └── Codex bypass
        └── resume
```

这组组合没有实际测试。

外层 Seatbelt 实验仅执行了一次新的 `exec`。

因此，“resume 权限零衰减”目前没有完整证据。

## T08：两种 UI 回调有真实证据，global 与恢复仍未验证

原始 MCP 日志确实出现：

```text
probe_identity_and_card
probe_app_callback: inline_card
probe_open_workbench
probe_app_callback: workbench_pane
```

这是可以保留的重要成果。

根据服务器侧时间戳计算：

- 内嵌卡片首次回调约 **781 ms**。
- 工作台回调约 **784 ms**。

报告的 `<780ms` 略有偏差，而且这两个数值也不是完整端到端交互延迟。

此外，`setup_t04_t08_plugin.mjs:156` 对工作台和全屏视图使用同一份 HTML，回调统一标记为 `workbench_pane`。

因此无法凭日志区分右侧栏和全屏页。

以下能力尚未正式验收：

- `global` 全屏独立入口。
- 关闭重开后的状态恢复。
- iframe 重建。
- 分页和超大结果。
- 宿主并发限制。
- `visibility: ["app"]` 的真实访问控制效果。

值得注意的是，原始日志里出现了两次 `inline_card` 回调。这已经提示 UI 初始化可能重复发生。

生产版所有 UI 初始化和写操作必须考虑幂等。

## T10：两个会话记住不同暗号，不能证明物理隔离

`task-216.log` 确实记录了不同的 `thread_id`，两个 Bot 也分别恢复了自己的角色信息。

这一点成立。

但修正脚本向 Bot B 发送的 Prompt 为：

```text
Reply ONLY with your role and secret code,
and say whether you know STAT-101.
```

测试本身已经将 Bot A 的秘密提供给 Bot B。

随后判定：

```js
botBRememberedArchOnly:
  rB2.stdout.includes('ARCH-202')
```

它甚至没有检查 Bot B 是否还包含其他 Bot 的秘密。

这只能算一个上下文恢复演示。

严格的隔离测试还需要：

- 每轮随机产生不可预测的独立标记。
- 不在另一方 Prompt 中泄露标记。
- 交叉验证 `Provider Session` 所有权。
- 验证其他 Bot 运行目录、缓存及历史不可访问。
- 验证错误的 Session ID 不会造成越权恢复。
- 验证 Hub 不会并发恢复同一个物理 Session。

当前证据无法支持“100% 互不串味”。

---

# 七、T09：Hub 单例和崩溃恢复存在确定性缺陷

这是除安全隔离之外，我最反对直接沿用 Phase 0 探针实现的部分。

## 7.1 `hub.lock` 并没有实现排他锁

`test_t09_t12_hub.mjs:34–55` 大致执行：

```text
检查 lock 是否存在
读取 PID
探测 Socket
判断是否已有实例
写入 lock 文件
删除已有 Socket 文件
启动服务
```

这是一组独立操作，没有原子排他获取。

两个 Hub 同时冷启动时可能出现：

| 时间 | Hub A | Hub B |
|---|---|---|
| t1 | 检查 lock 不存在 | |
| t2 | | 检查 lock 不存在 |
| t3 | 写入 A 的 PID | |
| t4 | | 写入 B 的 PID |
| t5 | 开始监听 | |
| t6 | | 删除已有 Socket 路径并尝试监听 |

此时两个进程可能都认为自己是唯一 Hub。

另一个风险是，第一实例已经持有有效 PID，但 Socket 尚未就绪，第二实例就可能将其视为失效。

原测试实际上是：

```js
hub1 = await startHub();
const hub2 = await startHub();
```

它等待第一个 Hub 完全 READY 后，才启动第二个。

所以此次测试覆盖了稳定运行状态下的重复启动，没有覆盖最关键的冷启动竞争。

**正式实现必须使用进程生命周期内持续持有的操作系统排他锁，并在取得锁之后才处理 Socket 和数据库恢复。**

SQLite WAL 无法代替 Hub 单例锁。数据库能协调写事务，并不能保证只有一个调度器发起外部副作用。

---

## 7.2 崩溃恢复中的 `SUCCEEDED` 是人为制造的

`test_t09_t12_hub.mjs:110` 附近：

```js
if (preWriteComplete) {
  writeFileSync(outFile, 'RESULT_DATA\n__COMPLETED_OK__\n');
}
```

随后才：

```js
spawn(...)
```

测试先写入成功标记，再启动一个仍然需要运行 15 秒的进程。

Hub 崩溃重启后：

```js
if (content.includes('__COMPLETED_OK__')) {
  // 标记为 SUCCEEDED
  continue;
}
```

这产生了严重问题：

**此时任务在物理上仍可能运行，但数据库已经宣告成功。**

而且 `continue` 会跳过后面的孤儿进程清理逻辑。

也就是说，该测试实际证明了当前恢复算法能够把仍然运行的任务错误标记为成功，并可能保留未被终止的后台进程。

这与报告宣称的“孤儿运行态任务自动围栏清理”有直接冲突。

更糟糕的是，如果未来生产实现将模型输出文本作为成功凭证，那么模型输出内容本身就可能影响任务终态。

正确设计应当使用由可信执行监督器产生的结构化完成记录，至少包含：

```text
task_id
attempt_id
worker_identity
exit_code
termination_signal
output_digest
finished_at
```

并严格校验任务归属、执行代次和完整性。

---

## 7.3 其他明确缺陷

| 缺陷 | 后果 |
|---|---|
| `INSERT RUNNING` 后才 spawn | 崩溃后可能留下尚未实际运行的记录 |
| spawn 后才持久化 PID | 存在无法通过数据库定位的孤儿进程窗口 |
| 仅根据 PID 判断身份 | PID 复用时可能误操作无关进程 |
| 仅发送 SIGTERM | 无法证明进程已经退出 |
| 恢复只扫描 RUNNING | 恢复过程中再次崩溃会遗留 RECOVERING |
| `close` 回调未检查退出码 | 非正常退出也可能被标记 SUCCEEDED |
| 状态更新未严格校验 `attempt_id` | 旧运行结果可能覆盖新尝试 |
| `idempotency_key` 未绑定请求摘要 | 相同键、不同请求可能错误复用结果 |

因此 T09 不能直接沿用探针实现。

值得保留的部分是 SQLite、唯一约束、TaskRun 分离和恢复状态机的总体设计。

---

# 八、T11 / T12：有效的单元级验证，未完成系统级验收

## T11：30 个 Socket 请求成功属实

原始执行记录：

```json
{
  "uniqueTaskIdsCreated": 1,
  "workersActuallySpawnedForIdem001": 1,
  "multiClient30OpsSucceeded": true,
  "multiClient30OpsTotalMs": 4
}
```

这些数字有真实依据。

但是源码使用一个 Node.js 进程创建 30 个 Socket 请求，连接同一个 Hub，并由同一个 `DatabaseSync` 实例处理。

其中一半是 `ping`，另外一半的提交只使用有限数量的重复幂等键。

因此它没有真正验证：

- 两个 Antigravity 窗口。
- 两个独立 MCP Server 进程。
- 多项目身份隔离。
- 多进程同时冷启动。
- 长连接断线重连。
- 数据库写竞争。
- 大结果传输与背压。

可以将其标记为 Socket RPC 基础并发测试通过。

## T12：调度策略分支成立，真实休眠未测试

`test_t09_t12_hub.mjs:316–344` 直接输入：

```js
nowMs
dueAtMs
graceMinutes
precheckExitCode
```

并调用 `evaluateScheduleWake()`。

验证了：

- 迟到补跑。
- 同一时间槽去重。
- 超过宽限期跳过。
- 退出码三态映射。
- 创建故障提醒。

但没有真的执行预检脚本，也没有真实合盖、唤醒或者发生系统时钟跳变。

更重要的是，当前代码直接将时间槽标记为：

```text
EXECUTED_CATCHUP
```

却没有实际生成对应执行任务。

正式实现中，如果调度槽已经标记为执行，随后进程在任务创建前崩溃，就可能永久丢失该次任务。

需要将调度槽占用和任务入队纳入同一个数据库事务。

---

# 九、普通 `agentapi send-message` 在 Phase 1 的落地限制

我认可它作为一种有潜力的宿主原生通知机制。

但它目前不具备可靠消息队列的证据基础，也不应直接成为任务完成协议。

## 9.1 必须区分四种不同的成功

```text
任务完成并持久化
        ↓
宿主接受投递请求
        ↓
目标会话开始新推理
        ↓
目标会话实际处理并确认消息
```

现有实验在特定场景下观察到了前面几个阶段，但没有建立端到端确认机制。

CLI 返回成功，不代表：

- 模型一定已经开始推理。
- 任务结果已经展示。
- 消息一定被消费。
- 用户已经看到结果。
- 后续不会发生重复通知。

## 9.2 `GetConversation` 预检查存在竞态

即使按报告建议执行：

```text
GetConversation → IDLE → send-message
```

仍可能发生：

```text
t1  Hub 查询到 IDLE
t2  用户发出新的请求
t3  会话进入 RUNNING
t4  Hub 发送任务完成通知
```

在没有宿主原子条件投递接口的情况下，这一窗口无法仅通过查询状态消除。

因此预检查只能作为减少冲突的措施，不能作为严格的并发互斥。

## 9.3 普通系统消息仍可能触发递归

报告强调普通 `send-message` 会产生系统消息身份。

即便后续确实验证了该角色语义，也不能自动保证内容可信。

外部 Bot 的结果可能包含不可信文本。将它们直接拼入系统级通知，反而可能提升这些内容在模型上下文中的影响。

建议自动通知只携带由 Hub 生成的最小结构化摘要：

```json
{
  "event": "TASK_COMPLETED",
  "task_id": "task_xxx",
  "delivery_id": "delivery_xxx"
}
```

完整结果由主控通过受权限控制的查询工具读取。

尤其不能仅凭普通消息触发的下一次推理，就将其视为用户主动授权。

## 9.4 Phase 1 应提前引入持久化通知记录

v2.1 当前路线图将 `bot_inbox` 放在 Phase 2，但 Phase 0 报告希望在 Phase 1 使用自动唤醒。

这两者存在依赖冲突。

建议提前引入最小 `delivery_outbox` 表：

```text
delivery_id
task_id
target_conversation_id
origin
status
attempt_count
next_attempt_at
created_at
acknowledged_at
```

任务终态和通知记录在同一个事务内提交。

建议通知状态：

```text
PENDING
  ├─ DEFERRED
  ├─ SENT
  ├─ ACKNOWLEDGED
  └─ FAILED
```

并实施：

- 每个目标会话串行投递。
- 重复事件合并。
- 最大重试次数。
- 通知冷却时间。
- 用户归档、删除、停用后的停止策略。
- 模型调用次数及成本限制。
- 发送结果不确定时的明确处理。

当身份绑定、会话状态或投递结果无法确认时，保留任务结果，停止主动唤醒。

Phase 1 完全可以先依靠工作台和进度卡片完成异步闭环。

---

# 十、当前仓库工程状态复审

还有几个报告没有说明的工程问题。

## 10.1 实验尚不可独立复现

当前 `git status --short` 显示：

```text
?? docs/
?? hooks.json
?? mcp_config.json
?? phase0/
?? plugin.json
```

`git ls-files` 没有任何已跟踪文件。

仓库的 `phase0/` 目前只有：

```text
phase0/
├── mcp_probe_server.mjs
└── pre_tool_probe.mjs
```

核心实验脚本全部保存在 Antigravity 的会话 scratch 目录中。

报告引用的重要证据也主要保存在宿主会话日志里。

这意味着一旦对应 Antigravity 会话被清理，仓库无法独立重现 Phase 0 的实验。

正式开发前应当归档：

- 原始测试脚本及修正版本。
- 脱敏后的实际执行结果。
- 对应环境版本。
- 固定的期望结果与失败断言。
- 已知失败和未验证边界。
- 可重复运行的测试入口。

## 10.2 测试缺少真正的断言

绝大部分测试将布尔值写入 JSON，随后正常退出。

例如：

```js
{
  allowCallReachedMcp: false,
  denyCallBlockedBeforeMcp: true
}
```

整个脚本仍然可以成功退出。

这意味着脚本执行成功和实验通过没有形成可靠关系。

正式回归测试必须满足：

- 前置条件不成立时标记为 `INCONCLUSIVE`。
- 预期行为未发生时显式失败。
- 工具根本未执行时不能判定权限拦截成功。
- 缺少原始证据时不能标记为安全验证通过。
- 失败产生非零退出码。

## 10.3 当前宿主仍然存在探针插件

我确认当前：

```text
~/.gemini/config/plugins/agent-pod
    -> /Users/yang/Projects/agent-pod
```

软链接仍然存在。

虽然 [hooks.json](hooks.json) 已经关闭了 Hook，但 [mcp_config.json](mcp_config.json) 仍然指向探针 MCP Server。

而 MCP Server 仍保留向固定 `/tmp` 文件记录调用参数的逻辑。

因此报告中“宿主环境干干净净”的表述不够准确。

Hook 已关闭，探针插件的注册入口仍然保留。正式实现前需要清理或替换这些调试逻辑，避免未来业务参数被写入临时日志。

---

# 十一、对 v2.1 架构本身的最终评价

尽管 Phase 0 的安全验证存在严重问题，我不建议推翻 v2.1。

以下架构决策是正确的：

| 架构决策 | 评审结果 |
|---|---|
| Single-Writer Hub | ✅ 保留 |
| SQLite WAL | ✅ 保留 |
| MCP Server 无状态薄客户端 | ✅ 保留 |
| Thread 与 Provider Session 解耦 | ✅ 强烈保留 |
| Task 与 TaskRun 分离 | ✅ 强烈保留 |
| 幂等键与崩溃恢复状态机 | ✅ 保留，重写实现 |
| Inbox 持久化权威数据源 | ✅ 保留，提前实现最小版本 |
| ExecutionContext 权限模型 | ✅ 保留，补齐可信身份链 |
| MCP App 内嵌与工作台入口分离 | ✅ 保留 |
| 统一外层 Seatbelt 强制覆盖所有 CLI | ❌ 暂不批准 |
| 普通消息自动唤醒作为默认机制 | ❌ 暂不批准 |

另外，v2.1 还有两个需要修正的文字承诺：

1. `git HEAD / git status` 快照不足以支持任意工作区的一键完整回滚，尤其是存在未提交修改和未跟踪文件时。
2. Markdown 写入前哈希检查与随后原子替换之间仍存在竞争窗口，不能直接宣称消除了全部并发覆盖风险。

这两个问题可以分别留在相关实现阶段解决，不必扩大当前 Phase 0 的工作范围。

---

# 十二、Phase 1 准入硬性工程约束

按照你的要求，只列最关键的五条。

## ① 外部执行环境必须默认最小权限，失败即拒绝

禁止将当前 `(allow default)` 与 Codex bypass 的组合直接投入正式运行。

首次执行和 `resume` 均须验证实际文件、网络、IPC、凭据、工具及子进程边界。无法证明隔离时，降级到受限材料模式或停止执行。

## ② 所有副作用必须由 Hub 基于可信身份授权

必须验证 Lazy MCP、Eager MCP、并发调用、应用回调和 Hook 异常场景。

禁止通过最近一次 Hook、参数哈希或时间窗口推断调用身份。缺失可信关联时默认拒绝具有副作用的操作，并关闭自动派单与自动重入。

## ③ Hub 必须具备真实排他锁和可信崩溃恢复

采用操作系统级排他锁、事务化幂等提交、唯一 `attempt_id` 与可信完成记录。

必须补测同时冷启动、执行中强杀、恢复中再次崩溃、孤儿进程和旧结果覆盖。禁止依据模型文本或普通输出标记判定任务成功。

## ④ 任务结果必须先持久化，自动唤醒只能作为可选通知

Phase 1 提前实现最小持久化通知队列。

普通 `send-message` 默认关闭，直到补齐繁忙、归档、关闭、重启、重复投递和防重入验证。任何通知失败都不得导致任务结果丢失、重复执行或无限推理。

## ⑤ 所有准入结论必须具备可复现的自动化证据

将测试源码、脱敏日志、环境版本和明确断言纳入 Git。

清晰区分 `PASS`、`FAIL`、`INCONCLUSIVE` 和 `NOT TESTED`。安全测试必须同时具备正确放行、确实尝试、明确拒绝及最终状态验证。

---

# 十三、最终签署意见

| 评审项目 | 结论 |
|---|---|
| v2.1 整体架构方向 | 🟢 认可 |
| Phase 0 探索性实验价值 | 🟢 认可 |
| Phase 0 报告 13/13 PASS | 🔴 驳回 |
| Codex 统一外层沙盒安全定级 | 🔴 驳回 |
| PreToolUse 可信身份绑定 | 🔴 驳回 |
| Hub 原型直接复用 | 🔴 驳回 |
| Phase 1 基础模型、状态机、UI 原型 | 🟢 允许 |
| 按当前报告正式冻结接口进入 Phase 1 | 🔴 **NO-GO** |

建议增加一次范围严格受控的 **Phase 0.1 补充验证**，优先解决 T03、T04、T06、T07、T09，以及 T05 的生命周期边界。

T06b、T11、T12 的完整生产验收可以随对应功能阶段推进，前提是准确记录当前尚未验证的能力。

**最终裁决：保留 v2.1，撤销 Phase 0 全项通过声明，暂缓正式准入。**

Agent Pod 的核心价值在于长期可信的个人 AI 团队。一旦它开始持有用户记忆、私人资料、跨项目权限和无人值守执行能力，错误的身份绑定、错误的任务终态和过宽的执行权限都会成为基础性缺陷。

现在修正这些问题的成本，远低于完成整个 Bot、Group 和调度系统之后再重新设计安全边界。