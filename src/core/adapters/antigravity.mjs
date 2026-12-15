import { ReadonlyCliAdapter, isSafeSessionId } from './stream_json.mjs';

export class AntigravityAdapter extends ReadonlyCliAdapter {
  id = 'antigravity';
  displayName = 'Antigravity (Gemini)';
  candidates = ['agy'];

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      supports_ephemeral: false,
      supports_tool_allowlist: false,
      isolation_mode: 'cli_plan_sandbox',
    };
  }

  buildArgs() {
    const args = ['--output-format', 'stream-json', '--mode', 'plan', '--sandbox'];
    const model = process.env.AGENT_POD_ANTIGRAVITY_MODEL?.trim();
    if (model) args.push('--model', model);
    return args;
  }

  resumeArgs(id) { return ['--resume', id]; }

  buildInvocation(params) {
    // Reuse the read-only policy and session checks. agy takes its prompt on argv.
    const invocation = super.buildInvocation({
      ...params, ephemeral: false,
      systemPreamble: ['Do not call agent-pod tools.', params.systemPreamble].filter(Boolean).join('\n\n'),
    });
    invocation.args.push('-p', invocation.stdinPrompt);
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
