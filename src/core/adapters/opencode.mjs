import { ReadonlyCliAdapter, isSafeSessionId, readEvent } from './stream_json.mjs';

export class OpenCodeAdapter extends ReadonlyCliAdapter {
  id = 'opencode';
  displayName = 'OpenCode CLI';
  ephemeralFlag = '--archived';
  resumeArgs(id) { return ['--session', id]; }

  buildArgs() {
    const args = ['run', '--format', 'json', '--agent', 'plan'];
    const model = process.env.AGENT_POD_OPENCODE_MODEL?.trim();
    if (model) args.push('-m', model);
    return args;
  }

  parseEventLine(line) {
    const ev = readEvent(line);
    if (!ev) return null;
    const out = { rawType: ev.type };
    const id = ev.sessionID || ev.part?.sessionID;
    if (isSafeSessionId(id)) out.providerSessionId = id;
    if (ev.type === 'step_start') {
      out.stage = 'reasoning';
    } else if (ev.type === 'tool_use') {
      out.isToolCall = true;
      out.stage = 'running_tool';
      out.toolSummary = String(ev.part?.tool || ev.tool || 'tool_use').slice(0, 140);
    } else if (ev.type === 'text' && typeof ev.part?.text === 'string') {
      out.agentMessageAppend = ev.part.text;
      out.stage = 'drafting_response';
    } else if (ev.type === 'step_finish') {
      out.turnCompleted = true;
      out.stage = 'turn_completed';
    } else if (ev.type === 'error') {
      out.turnFailed = true;
      out.errorText = String(ev.error?.message || ev.message || 'OpenCode error').slice(0, 400);
    }
    return out;
  }
}
