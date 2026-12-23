import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { buildSafeChildEnv, execProbe, resolveExecutable, resolveSpawnCommand } from './base.mjs';

export const SAFE_SESSION_ID_RE = /^(?!-)[A-Za-z0-9._:-]{4,128}$/;

export function isSafeSessionId(id) {
  return typeof id === 'string' && SAFE_SESSION_ID_RE.test(id);
}

export function formatReadonlyAdvisorPrompt(systemPreamble, prompt) {
  return [
    'You are a read-only advisor. Only inspect files and report findings. Do not edit files or run shell commands.',
    systemPreamble?.trim(),
    prompt,
  ].filter(Boolean).join('\n\n');
}

export function probeCliBinary(candidates, { binaryOverride, versionArgs = ['--version'], asyncProbe = false } = {}) {
  let bin = binaryOverride;
  if (!bin) {
    for (const name of candidates) {
      bin = resolveExecutable(name);
      if (bin) break;
    }
  }
  const options = {
    env: buildSafeChildEnv({ includeProxyEnv: true }), encoding: 'utf8', timeout: 3000,
    killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true,
  };
  const result = probe => {
    const version = probe?.status === 0 ? probe.stdout.trim() || probe.stderr.trim() || null : null;
    return { checkedAt: Date.now(), bin: bin || null, version, available: Boolean(version) };
  };
  if (!bin) return result(null);
  if (asyncProbe) return execProbe(bin, versionArgs, options).then(result);
  let resolved;
  try {
    resolved = resolveSpawnCommand(bin, versionArgs);
  } catch (error) {
    return result({ status: null, stdout: '', stderr: String(error?.message || error), error });
  }
  return result(spawnSync(resolved.cmd, resolved.args, options));
}

export class ReadonlyCliAdapter {
  #probe;
  #refreshPromise;

  constructor({ binaryOverride } = {}) {
    this.binaryOverride = binaryOverride;
  }

  async refreshCapabilities() {
    this.#refreshPromise ??= Promise.resolve(probeCliBinary(this.candidates ?? [this.id], {
      binaryOverride: this.binaryOverride, asyncProbe: true,
    })).then(probe => {
      this.#probe = probe;
      return this.getCapabilities();
    }).finally(() => { this.#refreshPromise = null; });
    return this.#refreshPromise;
  }

  getCapabilities() {
    if (!this.#probe) {
      this.#probe = probeCliBinary(this.candidates ?? [this.id], { binaryOverride: this.binaryOverride });
    } else if (Date.now() - this.#probe.checkedAt >= 600_000) {
      void this.refreshCapabilities();
    }
    const { available, bin, version } = this.#probe;
    return {
      agent_id: this.id, available, binary_path: bin, version,
      session_storage: 'native', supports_resume: available, supports_ephemeral: available,
      supports_progress_events: available, supports_cancel: available,
      supports_tool_allowlist: available && this.id !== 'opencode',
      supported_write_policies: ['readonly'], isolation_mode: 'cli_readonly_tools',
      required_flags_verified: false, seatbelt_read_isolation_verified: false,
      seatbelt_workspace_write_verified: false, supports_readonly_sandbox: false,
      supports_workspace_write_sandbox: false, supports_private_data_read_deny: false,
    };
  }

  buildInvocation({ prompt, cwd, writePolicy = 'readonly', resumeSessionId = null, ephemeral = false, systemPreamble }) {
    if (writePolicy !== 'readonly') {
      throw Object.assign(new Error(`${this.displayName} only supports readonly`), { code: 'FORBIDDEN_WRITE_POLICY' });
    }
    if (resumeSessionId !== null && !isSafeSessionId(resumeSessionId)) {
      throw Object.assign(new Error('Invalid resumeSessionId'), { code: 'INVALID_PARAMS' });
    }
    const caps = this.getCapabilities();
    if (!caps.available) throw Object.assign(new Error(`${this.displayName} unavailable`), { code: 'PROVIDER_UNAVAILABLE' });
    const realCwd = realpathSync(cwd);
    const args = this.buildArgs(realCwd);
    if (resumeSessionId) args.push(...this.resumeArgs(resumeSessionId));
    else if (ephemeral) args.push(this.ephemeralFlag);
    const resolved = resolveSpawnCommand(caps.binary_path, args);
    return {
      cmd: resolved.cmd,
      args: resolved.args,
      cwd: realCwd,
      includeProxyEnv: true,
      stdinPrompt: formatReadonlyAdvisorPrompt(systemPreamble, prompt),
    };
  }

  ephemeralFlag = '--no-session-persistence';
  resumeArgs(id) { return ['-r', id]; }
  parseEventLine(line) { return parseStreamJsonEventLine(line); }
}

export function readEvent(line) {
  try {
    const ev = JSON.parse(line);
    return ev && typeof ev.type === 'string' ? ev : null;
  } catch {
    return null;
  }
}

export function assistantText(content) {
  return Array.isArray(content)
    ? content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
    : '';
}

export function parseStreamJsonEventLine(line) {
  const ev = readEvent(line);
  if (!ev) return null;
  const out = { rawType: ev.type };
  if (isSafeSessionId(ev.session_id)) out.providerSessionId = ev.session_id;
  if (ev.type === 'system' && ev.subtype === 'init') {
    out.stage = 'session_initialized';
  } else if (ev.type === 'assistant') {
    const content = ev.message?.content;
    const text = assistantText(content);
    if (text) {
      out.agentMessage = text;
      out.stage = 'drafting_response';
    }
    const tool = Array.isArray(content) && content.find(c => c?.type === 'tool_use');
    if (tool) {
      out.isToolCall = true;
      out.stage = 'running_tool';
      out.toolSummary = String(tool.name || 'tool_use').slice(0, 140);
    }
  } else if (ev.type === 'result') {
    out.stage = 'turn_completed';
    if (ev.is_error) {
      out.turnFailed = true;
      out.errorText = String(ev.result || 'Provider error').slice(0, 400);
    } else {
      out.turnCompleted = true;
      if (typeof ev.result === 'string' && ev.result) out.agentMessage = ev.result;
    }
  } else if (ev.type === 'error') {
    out.turnFailed = true;
    out.errorText = String(ev.error?.message || ev.message || ev.error || 'Provider error').slice(0, 400);
  }
  return out;
}
