import { execFileSync } from 'node:child_process';
import { resolveExecutable } from './base.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIRED_EXEC_FLAGS = ['--sandbox', '--ignore-user-config', '--disable', '--ephemeral', '--json'];

export class CodexAdapter {
  id = 'codex';
  displayName = 'OpenAI Codex CLI';
  #cachedProbe = null;

  #probeBinary() {
    if (this.#cachedProbe && Date.now() - this.#cachedProbe.checkedAt < 60000) {
      return this.#cachedProbe;
    }
    const bin = resolveExecutable('codex');
    if (!bin) {
      this.#cachedProbe = { checkedAt: Date.now(), bin: null, version: null, flagsVerified: false };
      return this.#cachedProbe;
    }
    let version = null;
    let flagsVerified = false;
    try {
      version = execFileSync(bin, ['--version'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const helpText = execFileSync(bin, ['exec', '--help'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      flagsVerified = Boolean(version) && REQUIRED_EXEC_FLAGS.every((f) => helpText.includes(f));
    } catch {
      flagsVerified = false;
    }
    this.#cachedProbe = { checkedAt: Date.now(), bin, version, flagsVerified };
    return this.#cachedProbe;
  }

  getCapabilities() {
    const probe = this.#probeBinary();
    const ready = Boolean(probe.bin && probe.flagsVerified);
    return {
      agent_id: this.id,
      available: ready,
      binary_path: probe.bin,
      version: probe.version,
      required_flags_verified: probe.flagsVerified,
      session_storage: 'native',
      supports_resume: ready,
      supports_ephemeral: ready,
      supports_progress_events: ready,
      supports_readonly_sandbox: ready,
      supports_tool_allowlist: false,
      supports_cancel: ready,
      supported_write_policies: ready ? ['readonly'] : [],
      isolation_mode: ready ? 'codex_native_seatbelt_readonly' : 'unverified_disabled',
      known_limitations: [
        'macOS native codex --sandbox read-only blocks filesystem writes and disables MCP/apps/plugins/hooks, but runs under the same macOS UID so world/user-readable local files remain readable by shell commands.',
      ],
    };
  }

  buildInvocation({ prompt, cwd, writePolicy = 'readonly', resumeSessionId = null, ephemeral = false, systemPreamble = '' }) {
    if (writePolicy !== 'readonly') {
      throw new Error(`CodexAdapter Phase 1 enforces writePolicy="readonly" (got "${writePolicy}")`);
    }
    const probe = this.#probeBinary();
    if (!probe.bin || !probe.flagsVerified) {
      throw new Error('Codex CLI binary missing or failed mandatory read-only flag verification');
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
      cmd: probe.bin,
      args,
      cwd,
      stdinPrompt: fullStdin,
      extraEnv: {},
    };
  }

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
