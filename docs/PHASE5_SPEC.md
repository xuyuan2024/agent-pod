# Agent Pod Phase 5 Specification — Multi-CLI Read-Only Advisors (`@omp`, `@qoder`, `@codebuddy`, `@opencode`)

> **Design Principle (Personal Single-User Mac Tool)**:
> Keep Phase 5 **clean, modular, honest about capabilities, and zero-bloat** — NO database schema bump required (`SCHEMA_VERSION` stays `17`), NO speculative enterprise/multi-tenant scaffolding.

## Core Scope & Invariants
1. **Codex-Only `workspace_write` Rule Preserved**:
   - ONLY `codex` supports `write_policy: "workspace_write"`.
   - All four new Phase 5 adapters (`omp`, `qoder`, `codebuddy`, `opencode`) **strictly advertise `supported_write_policies: ['readonly']`** and reject any `writePolicy !== 'readonly'` with `FORBIDDEN_WRITE_POLICY`.
   - Persistent Bots created with `provider: "omp" | "qoder" | "codebuddy" | "opencode"` automatically inherit `write_policy_max: "readonly"` (existing `BotManager` enforcement).
2. **Honest Capability Matrix (`pod_agents`)**:
   - Each adapter probes its local binary once (60s cache) with a short timeout (`--version`), reporting `available`, `binary_path`, `version`, `supported_write_policies: ['readonly']`, `supports_resume`, `supports_ephemeral`, `supports_progress_events`, `supports_tool_allowlist`, `isolation_mode: 'cli_readonly_tools'`, and `seatbelt_read_isolation_verified: false` (never overclaiming kernel read-deny for non-Codex CLIs).
   - Missing binaries degrade gracefully (`available: false`, zero Hub startup failure).
3. **Empirically Verified CLI Invocations & Event Schemas**:
   All 4 binaries were verified directly on macOS against their installed versions:

   - **Shared helper (`src/core/adapters/stream_json.mjs`)**:
     - `formatReadonlyAdvisorPrompt(systemPreamble, prompt)`: prefixes a concise read-only advisory note + `systemPreamble` + `prompt`.
     - `parseStreamJsonEventLine(line)`: parses Claude-style NDJSON `stream-json` (shared by **Qoder** and **CodeBuddy**):
       - `ev.session_id` (non-empty string) -> `providerSessionId`
       - `type === 'system' && subtype === 'init'` -> `stage = 'session_initialized'`
       - `type === 'assistant'` -> scans `ev.message?.content` array: `tool_use` -> `isToolCall = true`, `stage = 'running_tool'`, `toolSummary`; `text` -> `agentMessage` (joined text blocks), `stage = 'drafting_response'`
       - `type === 'result'` -> `stage = 'turn_completed'`; if `ev.is_error` -> `turnFailed = true`, `errorText = String(ev.result || 'Provider error').slice(0, 400)`; else `turnCompleted = true`, and if `typeof ev.result === 'string' && ev.result` -> `agentMessage = ev.result`.
       - `type === 'error'` -> `turnFailed = true`, `errorText`.
     - Safe session ID validator: `/^[A-Za-z0-9._:-]{4,128}$/` (rejects flag injection like leading `-`).

   - **1) `OmpAdapter` (`src/core/adapters/omp.mjs`, `id = 'omp'`, built-in `@omp`)**:
     - Binary resolution: `binaryOverride` (optional constructor param for clean tests) or `resolveExecutable('omp')`.
     - Invocation (`readonly` only, prompt via `stdinPrompt`):
       - `['-p', '--mode=json', '--cwd', realWorkspaceCwd, '--no-tools', '--tools=read,grep,glob', '--no-extensions', '--no-skills', '--no-rules', '--no-lsp', '--no-pty']`
       - If `resumeSessionId`: validate safe session ID and push `--resume=${resumeSessionId}`.
       - Else if `ephemeral`: push `'--no-session'`.
     - `parseEventLine(line)` (verified against `omp/19.6.1`):
       - `type === 'session'` && `typeof ev.id === 'string'` -> `providerSessionId = ev.id`, `stage = 'session_initialized'`
       - `type === 'turn_start'` -> `stage = 'reasoning'`
       - `type === 'tool_execution_start'` -> `isToolCall = true`, `stage = 'running_tool'`, `toolSummary`
       - `type === 'message_end'` or `type === 'turn_end'` when `ev.message?.role === 'assistant'`: extract `content` items where `c.type === 'text'` joined into `agentMessage`, `stage = 'drafting_response'`; if `ev.message?.stopReason === 'error'` -> `turnFailed = true`, `errorText`.
       - `type === 'agent_end'` -> extract last assistant message's text blocks if present, `turnCompleted = true`, `stage = 'turn_completed'` (also mark `turnCompleted = true` on `turn_end` when `stopReason !== 'error'`).
       - `type === 'error'` -> `turnFailed = true`, `errorText`.

   - **2) `QoderAdapter` (`src/core/adapters/qoder.mjs`, `id = 'qoder'`, built-in `@qoder`)**:
     - Binary resolution: `binaryOverride` or first found in `['qoderclicn', 'qodercli', 'qoder']`.
     - Invocation (`readonly` only, prompt via `stdinPrompt`):
       - `['-p', '-o', 'stream-json', '--cwd', realWorkspaceCwd, '--permission-mode', 'default', '--mcp-config', '{"mcpServers":{}}', '--tools', 'Read', 'Glob', 'Grep']`
       - If `resumeSessionId`: validate safe session ID and push `'-r', resumeSessionId`.
       - Else if `ephemeral`: push `'--no-session-persistence'`.
     - Event parser: `parseStreamJsonEventLine`.

   - **3) `CodeBuddyAdapter` (`src/core/adapters/codebuddy.mjs`, `id = 'codebuddy'`, built-in `@codebuddy`)**:
     - Binary resolution: `binaryOverride` or first found in `['codebuddy', 'cbc']`.
     - Invocation (`readonly` only, prompt via `stdinPrompt`):
       - `['-p', '--output-format', 'stream-json', '--permission-mode', 'default', '--tools', 'Read,Glob,Grep', '--disallowedTools', 'Write,Edit,Bash,PowerShell,NotebookEdit,EnterWorktree,CronCreate,CronDelete', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']`
       - If `resumeSessionId`: validate safe session ID and push `'-r', resumeSessionId`.
       - Else if `ephemeral`: push `'--no-session-persistence'`.
     - Event parser: `parseStreamJsonEventLine`.

   - **4) `OpenCodeAdapter` (`src/core/adapters/opencode.mjs`, `id = 'opencode'`, built-in `@opencode`)**:
     - Binary resolution: `binaryOverride` or `resolveExecutable('opencode')`.
     - Invocation (`readonly` only, prompt via `stdinPrompt`):
       - `['run', '--format', 'json', '--agent', 'plan']`
       - Optional model override if `process.env.AGENT_POD_OPENCODE_MODEL` is set (`['-m', model]`).
       - If `resumeSessionId`: validate safe session ID and push `'--session', resumeSessionId`.
       - Else if `ephemeral`: push `'--archived'`.
     - `parseEventLine(line)` (verified against `opencode v2.5.1`):
       - `ev.sessionID` (or `ev.part?.sessionID`) -> `providerSessionId`
       - `type === 'step_start'` -> `stage = 'reasoning'`
       - `type === 'tool_use'` -> `isToolCall = true`, `stage = 'running_tool'`, `toolSummary`
       - `type === 'text'` && `typeof ev.part?.text === 'string'` -> `agentMessageAppend = ev.part.text`, `stage = 'drafting_response'` (support `agentMessageAppend` cleanly in `hub.mjs` lines 705 & 1464 so multi-part OpenCode replies concatenate without losing earlier parts!)
       - `type === 'step_finish'` -> `turnCompleted = true`, `stage = 'turn_completed'`
       - `type === 'error'` -> `turnFailed = true`, `errorText = String(ev.error?.message || ev.message || 'OpenCode error').slice(0, 400)`.

4. **Hub, MCP Server & Skill Integration**:
   - **`src/core/hub.mjs`**:
     - Support optional `adapterOverrides` constructor option (e.g., `{ omp: { binaryOverride }, qoder: { binaryOverride }, ... }`) so offline deterministic tests can inject stub binaries cleanly without modifying `PATH`!
     - Register `omp`, `qoder`, `codebuddy`, `opencode` in `this.adapters`.
     - Register built-in read-only advisors `@omp`, `@qoder`, `@codebuddy`, `@opencode` in `this.builtinBots` (all `write_policy_max: 'readonly'`).
     - Support `ev.agentMessageAppend` in `#verifyAndParseEvents` (`:705`) and `#readEventsIncremental` (`:1464`): append with `''` (or `'\n'` if previous text exists and doesn't end with newline) so multi-part `text` events in OpenCode accumulate cleanly!
   - **`src/mcp/server.mjs`**:
     - Update tool descriptions for `pod_agents`, `pod_submit`, and `pod_bot_manage` to list `@codex`, `@omp`, `@qoder`, `@codebuddy`, `@opencode` (clearly noting ONLY `@codex` supports `workspace_write`).
   - **`skills/agent-pod/SKILL.md`**:
     - Document multi-CLI read-only advisors (`@omp`, `@qoder`, `@codebuddy`, `@opencode`), multi-model parallel councils (`members: ["@codex", "@qoder", "@codebuddy", "@omp"]`), and creating persistent Bots backed by any installed CLI provider.

5. **Focused Verification (`tests/phase5_multi_cli_adapters.test.mjs`)**:
   - **`P5-1` (Deterministic Offline Multi-CLI Integration — stub executables)**:
     - Injects stub binaries emitting authentic recorded JSON events for `omp`, `qoder`, `codebuddy`, and `opencode`.
     - Verifies `list_agents` capability matrix (`supported_write_policies: ['readonly']`, `seatbelt_read_isolation_verified: false`, detected version).
     - Verifies `write_policy: 'workspace_write'` is rejected (`FORBIDDEN_WRITE_POLICY`) for all 4 built-in advisors AND when attempting to create a Bot with `write_policy_max: 'workspace_write'` on any of the 4 providers.
     - Verifies **multi-model parallel independent council** (`members: ['@omp', '@qoder', '@codebuddy', '@opencode']`, `mode: 'independent'`, verifying all 4 receive their exact read-only flags & stdin prompts, multi-part `opencode` text concatenates cleanly, and all 4 settle `SUCCEEDED`).
     - Verifies **stateful `single` + `followup` session resume** across all 4 adapters (checking exact `--resume=<id>` / `-r <id>` / `--session <id>` argv passed on Turn 2, plus non-UUID OpenCode `ses_...` session ID binding!).
     - Verifies error event handling (`is_error: true` / `type: 'error'`) transitions run cleanly to `FAILED`, and missing binary gracefully reports `available: false`.
     - Verifies creating a persistent Bot backed by `qoder` (and running it cleanly in a multi-provider Group!).
   - **`P5-2` (Live Local Read-Only Smoke Test — auto-skips any unavailable/unauthenticated CLI)**:
     - Calls real local `@qoder` and `@codebuddy` (fast ~3s each!) via `AgentPodHub` in `mode: 'independent'`, `write_policy: 'readonly'` asking for an exact token reply, verifying real end-to-end execution through `supervisor.mjs` + `buildSafeChildEnv` + real JSON parsing!
