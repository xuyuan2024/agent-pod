import { execFileSync } from 'node:child_process';
import { resolveExecutable } from './base.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CodexAdapter {
  id = 'codex';
  displayName = 'OpenAI Codex CLI';

  getCapabilities() {
    const bin = resolveExecutable('codex');
    let version = null;
    if (bin) {
      try {
        version = execFileSync(bin, ['--version'], {
          encoding: 'utf8',
          timeout: 4000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {}
    }
    return {
      agent_id: this.id,
      available: Boolean(bin),
      binary_path: bin,
      version,
      session_storage: 'native',
      supports_resume: true,
      supports_ephemeral: true,
      supports_progress_events: true,
      supports_readonly_sandbox: true,
      supports_tool_allowlist: false,
      supports_cancel: true,
      supported_write_policies: ['readonly'], // Phase 1 enforces strict native read-only only
      isolation_mode: 'codex_native_seatbelt_readonly',
    };
  }

  /**
   * Builds deterministic CLI command and arguments for Codex in native ~/.codex storage mode.
   * Forbids `--last` and forbids `--dangerously-bypass-approvals-and-sandbox`.
   */
  buildInvocation({ prompt, cwd, writePolicy = 'readonly', resumeSessionId = null, ephemeral = false, systemPreamble = '' }) {
    if (writePolicy !== 'readonly') {
      throw new Error(`CodexAdapter Phase 1 enforces writePolicy="readonly" (got "${writePolicy}")`);
    }
    const bin = resolveExecutable('codex');
    if (!bin) {
      throw new Error('Codex CLI binary not found in standard executable paths');
    }

    const args = [
      'exec',
      '--json',
      '--ignore-user-config',
      '--disable', 'apps',
      '--disable', 'plugins',
      '--disable', 'hooks',
      '--disable', 'memories',
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '-C', cwd,
    ];

    if (resumeSessionId) {
      if (!UUID_RE.test(resumeSessionId)) {
        throw new Error(`Invalid Codex resumeSessionId UUID: "${resumeSessionId}" (--last is strictly forbidden)`);
      }
      args.push('resume', resumeSessionId, '-');
    } else {
      if (ephemeral) {
        args.push('--ephemeral');
      }
      args.push('-');
    }

    const fullStdin = systemPreamble
      ? `${systemPreamble.trim()}\n\n---\n\n${prompt}`
      : prompt;

    return {
      cmd: bin,
      args,
      cwd,
      stdinPrompt: fullStdin,
      extraEnv: {},
    };
  }

  /**
   * Parses a single JSONL stdout line from `codex exec --json` into normalized progress state.
   * Model output text is treated purely as untrusted content data, never as completion authority.
   */
  parseEventLine(line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return null;
    }
    if (!ev || typeof ev !== 'object') return null;

    const out = { rawType: ev.type || 'unknown' };
    if (typeof ev.thread_id === 'string' && UUID_RE.test(ev.thread_id)) {
      out.providerSessionId = ev.thread_id;
    }
    if (ev.type === 'thread.started') {
      out.stage = 'session_initialized';
    } else if (ev.type === 'turn.started') {
      out.stage = 'reasoning';
    } else if (ev.type === 'item.started') {
      const itemType = ev.item?.type || 'step';
      out.stage = itemType === 'command_execution' ? 'running_readonly_tool' : `item:${itemType}`;
      if (itemType === 'command_execution' || itemType === 'mcp_tool_call') {
        out.isToolCall = true;
        out.toolSummary = (ev.item?.command || ev.item?.name || itemType).toString().slice(0, 140);
      }
    } else if (ev.type === 'item.completed') {
      if (ev.item?.type === 'agent_message' && typeof ev.item?.text === 'string') {
        out.agentMessage = ev.item.text;
        out.stage = 'drafting_response';
      }
    } else if (ev.type === 'turn.completed') {
      out.stage = 'turn_completed';
      out.usage = ev.usage || null;
    } else if (ev.type === 'error' || ev.type === 'turn.failed') {
      out.errorText = (ev.message || ev.error?.message || JSON.stringify(ev)).slice(0, 500);
    }
    return out;
  }
}
