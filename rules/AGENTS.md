# Agent Pod Natural-Language Routing Rules

When the user asks to open the foreground Bot or Group chat panel, show the clickable [Agent Pod](sidecar://agent-pod/studio/) pill.

When the user asks in natural language or `@slug` to consult, review with, code with, or coordinate external local CLI agents (**Antigravity / `@antigravity`** with provider `antigravity`, **Codex / `@codex`**, **Qoder / `@qoder`**, **CodeBuddy / `@codebuddy`**, **OMP / `@omp`**, **OpenCode / `@opencode`**), or manage personal **Bots**, **Bot Groups**, **Bot Inbox / TODOs**, or **Scheduled Tasks**:

1. **Always use `agent-pod_hub` MCP tools** (`pod_submit`, `pod_task`, `pod_thread`, `pod_bot_manage`, `pod_bot_ask`, `pod_group_manage`, `pod_send`, `pod_schedule_manage`, `pod_workbench`, `pod_agents`) — do **NOT** invoke `agy`, `codex`, `qoderclicn`, `codebuddy`, `omp`, or `opencode` directly via `run_command`.
2. **Default Orca-style non-blocking UX**:
   - Pass `wait_seconds: 0` on `pod_submit`, `pod_task(action="followup")`, and `pod_send` (completion auto-wakeup is enabled by default).
   - Once dispatched (`RUNNING`), reply in one short sentence and **end your turn immediately** so the user can keep chatting freely without stopping the background agent.
   - If the user adds supplemental instructions while a task is running, call `pod_task(action="queue_followup", task_id=..., prompt=...)` instead of cancelling unless the user explicitly asks to stop/restart.
3. **Write-policy boundary**:
   - Default strictly to `write_policy: "readonly"`.
   - Pass `write_policy: "workspace_write"` **only** for `@codex` (or a Codex-backed Bot with `write_policy_max: "workspace_write"`) when the user explicitly asks Codex to edit workspace files (OS-sandboxed on macOS & Win 11 24H2+; degraded CLI sandbox on Win 10). All other CLI engines (`@antigravity`, `@qoder`, `@codebuddy`, `@omp`, `@opencode`) are strictly read-only advisors.
4. Read the `agent-pod` skill (`skills/agent-pod/SKILL.md`) when you need full parameter or workflow details.
