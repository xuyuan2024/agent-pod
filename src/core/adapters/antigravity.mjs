import { release as osRelease } from 'node:os';
import { isWindowsBuildAtLeast } from './base.mjs';
import { ReadonlyCliAdapter, isSafeSessionId } from './stream_json.mjs';

const WIN11_24H2_BUILD = 26100;
const WIN32_MAX_ARGV_PROMPT_CHARS = 20_000;
const WIN32_MAX_CMDLINE_CHARS = 24_000;

// Estimate Windows CreateProcessW / CommandLineToArgvW serialized length for one argument.
function estimateWinArgLength(arg) {
  const s = String(arg ?? '');
  if (s.length > 0 && !/[\s"]/.test(s)) return s.length;
  let len = 2; // surrounding quotes
  let bs = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      bs++;
    } else if (ch === '"') {
      len += bs * 2 + 2; // double preceding backslashes + escaped quote
      bs = 0;
    } else {
      len += bs + 1;
      bs = 0;
    }
  }
  len += bs * 2; // double trailing backslashes before closing quote
  return len;
}

export function estimateWinCommandLineLength(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return 0;
  let total = argv.length - 1; // spaces separating arguments
  for (const arg of argv) {
    total += estimateWinArgLength(arg);
  }
  return total;
}

export class AntigravityAdapter extends ReadonlyCliAdapter {
  id = 'antigravity';
  displayName = 'Antigravity (Gemini)';
  candidates = ['agy'];

  constructor({ binaryOverride, platform = process.platform, releaseStr = osRelease() } = {}) {
    super({ binaryOverride });
    this._platform = platform;
    this._releaseStr = releaseStr;
  }

  #supportsSandbox() {
    if (this._platform !== 'win32') return true;
    return isWindowsBuildAtLeast(WIN11_24H2_BUILD, this._releaseStr);
  }

  getCapabilities() {
    const sandboxSupported = this.#supportsSandbox();
    return {
      ...super.getCapabilities(),
      supports_ephemeral: false,
      supports_tool_allowlist: false,
      isolation_mode: sandboxSupported ? 'cli_plan_sandbox' : 'cli_plan_mode_win10',
    };
  }

  buildArgs() {
    const args = ['--output-format', 'stream-json', '--mode', 'plan'];
    if (this.#supportsSandbox()) args.push('--sandbox');
    const model = process.env.AGENT_POD_ANTIGRAVITY_MODEL?.trim();
    if (model) args.push('--model', model);
    return args;
  }

  resumeArgs(id) { return ['--resume', id]; }

  buildInvocation(params) {
    // Reuse the read-only policy and session checks. agy takes its prompt on argv,
    // except on Windows when the serialized CreateProcessW command line would risk
    // exceeding the 32,767-char Win32 limit.
    const invocation = super.buildInvocation({
      ...params, ephemeral: false,
      systemPreamble: ['Do not call agent-pod tools.', params.systemPreamble].filter(Boolean).join('\n\n'),
    });
    const promptText = invocation.stdinPrompt;
    const serializedWinLen = this._platform === 'win32'
      ? estimateWinCommandLineLength([invocation.cmd, ...invocation.args, '-p', promptText])
      : 0;
    if (
      this._platform === 'win32' &&
      (promptText.length > WIN32_MAX_ARGV_PROMPT_CHARS || serializedWinLen > WIN32_MAX_CMDLINE_CHARS)
    ) {
      invocation.args.push('--input-format', 'stream-json');
      const ndjson = JSON.stringify({ event: 'user', message: { content: promptText } }) + '\n';
      return { ...invocation, stdinPrompt: ndjson };
    }
    invocation.args.push('-p', promptText);
    return { ...invocation, stdinPrompt: '' };
  }

  parseEventLine(line) {
    let ev;
    try { ev = JSON.parse(line); } catch { return null; }
    if (typeof ev?.event !== 'string') return null;
    const out = { rawType: ev.event };
    if (ev.event === 'init') {
      if (isSafeSessionId(ev.conversation_id)) out.providerSessionId = ev.conversation_id;
      out.stage = 'session_initialized';
    } else if (ev.event === 'step_update') {
      const step = ev.step_update;
      if (step?.step_type === 'agent_response') {
        if (typeof step.text_delta === 'string') out.agentMessageAppend = step.text_delta;
        out.stage = 'drafting_response';
      } else if (step?.state === 'ACTIVE' && step.step_type && !['user_input', 'system_message'].includes(step.step_type)) {
        out.isToolCall = true;
        out.stage = 'running_tool';
        out.toolSummary = String(step.step_type).slice(0, 140);
      }
    } else if (ev.event === 'result') {
      const res = ev.result ?? {};
      if (isSafeSessionId(res.conversation_id)) out.providerSessionId = res.conversation_id;
      if (res.status === 'SUCCESS') {
        if (typeof res.response === 'string') out.agentMessage = res.response;
        out.turnCompleted = true;
        out.stage = 'turn_completed';
      } else {
        out.turnFailed = true;
        out.errorText = String(res.error || res.status || 'Antigravity error').slice(0, 400);
      }
    }
    return out;
  }
}
