# Agent Pod

Native Personal AI Team, Multi-Agent Logical Threads, and Async Read-Only Advisor Hub for Antigravity.

## Architecture Highlights (Phase 1)

- **Single-Writer Hub (`sidecars/hub`)**: Enforced via an OS-level kernel `fcntl` exclusive lock (`ExclusiveHubLock` in SQLite `EXCLUSIVE` locking mode) held for the process lifetime and released automatically by the XNU kernel even on `SIGKILL`.
- **Authenticated Local IPC (`hub.sock`)**: Constant-time 256-bit `hub.token` (`0600`) verification on every request; MCP Server is a 100% stateless RPC client (never performs split-brain direct DB writes or unauthorized daemon spawns).
- **Per-Request Trusted ExecutionContext (`PreToolUse` -> MCP -> Hub)**: `hooks.json` mints single-use expiring `hook_tickets` bound to the host-injected `conversationId`, failing closed at Hub when missing, replayed, expired, or originating from a `system_delivery` turn.
- **Trusted Supervisor & Crash Recovery**: External CLIs run under `supervisor.mjs` in dedicated process groups (`PGID`) with sanitized environment whitelists. Completion status is determined strictly by HMAC-SHA256 supervisor receipts after confirmed process-group exit—never by model output text.
- **Native-Path Read-Only Codex Adapter**: Preserves `~/.codex` native authentication and `thread-writer-locks` while enforcing `--sandbox read-only --ignore-user-config --disable apps --disable plugins --disable hooks --disable memories`, exact UUID resumption (`UNIQUE(provider, provider_session_id)`), and per-session concurrency mutexes.
- **Separated Official MCP Apps (`ui://`)**: Distinct inline execution progress cards (`task-card.html`) and right-hand Aux Pane / Global Workbench (`workbench.html`) communicating exclusively over `postMessage` (`tools/call`) with paginated output reads below the 1 MiB host trajectory limit.

## Running Automated Verification Tests

```bash
npm test
```
