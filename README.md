# Agent Pod

Native Personal AI Team, Multi-Agent Logical Threads, and Async Read-Only Advisor Hub for Antigravity.

## Architecture Highlights (macOS & Windows 10/11)

- **Single-Writer Hub (`sidecars/hub`)**: Enforced via an OS-level kernel exclusive lock (`ExclusiveHubLock` in SQLite `EXCLUSIVE` locking mode) held for the process lifetime and released automatically by the OS kernel even on forceful termination.
- **Authenticated Local IPC (`hub.sock` / Windows Named Pipe)**: Constant-time 256-bit role-separated tokens verify every request over a Unix domain socket on macOS or a per-user Named Pipe (`\\.\pipe\agent-pod-...`) on Windows; MCP Server is a 100% stateless RPC client (never performs split-brain direct DB writes or unauthorized daemon spawns).
- **Per-Request Trusted ExecutionContext (`PreToolUse` -> MCP -> Hub)**: `hooks.json` mints single-use expiring `hook_tickets` bound to the host-injected `conversationId`, failing closed at Hub when missing, replayed, expired, or originating from a `system_delivery` turn.
- **Trusted Supervisor & Crash Recovery**: External CLIs run under `supervisor.mjs` with process-tree fencing and sanitized environment whitelists. Completion status is determined strictly by HMAC-SHA256 supervisor receipts after confirmed process exit—never by model output text.
- **Native-Path Codex & Multi-CLI Adapters**: Preserves `~/.codex` (`%USERPROFILE%\.codex` on Windows) native authentication and `thread-writer-locks`, enforcing OS-level sandboxing on macOS (Seatbelt) and Windows 11 24H2+ (`mxc`/elevated), with honest degraded CLI sandbox mode on Windows 10 when elevated Windows sandbox is not configured.
- **Separated Official MCP Apps (`ui://`)**: Distinct inline execution progress cards (`task-card.html`) and right-hand Aux Pane / Global Workbench (`workbench.html`) communicating exclusively over `postMessage` (`tools/call`) with paginated output reads below the 1 MiB host trajectory limit.

## Windows 10/11 Setup

- **Prerequisites**: Install **Node.js >= 22.13.0** (on system `PATH`, required for unflagged built-in `node:sqlite`) and **Git for Windows**.
- **Install Plugin**: Run `agy plugin install ./agent-pod` (or register the parent folder in `%USERPROFILE%\.gemini\config\plugins.json` with `include_only: ["agent-pod"]`, or copy into `%USERPROFILE%\.gemini\config\plugins\agent-pod\`). Avoid NTFS junctions (`mklink /J`).
- **Admin CLI**: Invoke with `node bin/agent-pod.mjs <status|workspaces|bots|groups|checks|schedules|user-md|cancel|wait>` (data root defaults to `%USERPROFILE%\PersonalBots`).
- **Codex Sandbox Parity**: Windows 11 24H2+ supports native OS container sandboxing (`mxc`); on Windows 10 without admin `elevated` setup, `@codex` degrades transparently to CLI `--sandbox` mode without private-data read-deny.

## Running Automated Verification Tests

```bash
npm test
```
