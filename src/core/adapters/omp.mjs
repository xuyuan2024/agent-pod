import { ReadonlyCliAdapter, assistantText, isSafeSessionId, readEvent } from './stream_json.mjs';

export class OmpAdapter extends ReadonlyCliAdapter {
  id = 'omp';
  displayName = 'OMP CLI';
  ephemeralFlag = '--no-session';
  resumeArgs(id) { return [`--resume=${id}`]; }

  buildArgs(cwd) {
    return ['-p', '--mode=json', '--cwd', cwd, '--no-tools', '--tools=read,grep,glob',
      '--no-extensions', '--no-skills', '--no-rules', '--no-lsp', '--no-pty'];
  }

  parseEventLine(line) {
    const ev = readEvent(line);
    if (!ev) return null;
    const out = { rawType: ev.type };
    if (ev.type === 'session') {
      if (isSafeSessionId(ev.id)) out.providerSessionId = ev.id;
      out.stage = 'session_initialized';
    } else if (ev.type === 'turn_start') {
      out.stage = 'reasoning';
    } else if (ev.type === 'tool_execution_start') {
      out.isToolCall = true;
      out.stage = 'running_tool';
      out.toolSummary = String(ev.toolName || ev.name || 'tool').slice(0, 140);
    } else if (['message_end', 'turn_end', 'agent_end'].includes(ev.type)) {
      const message = ev.type === 'agent_end' && Array.isArray(ev.messages)
        ? ev.messages.findLast(m => m?.role === 'assistant') : ev.message;
      if (message?.role === 'assistant') {
        const text = assistantText(message.content);
        if (text) {
          out.agentMessage = text;
          out.stage = 'drafting_response';
        }
        if (message.stopReason === 'error') {
          out.turnFailed = true;
          out.errorText = String(message.errorMessage || text || 'OMP error').slice(0, 400);
        }
      }
      if (!out.turnFailed && ev.type !== 'message_end') {
        out.turnCompleted = true;
        if (ev.type === 'agent_end') out.stage = 'turn_completed';
      }
    } else if (ev.type === 'error') {
      out.turnFailed = true;
      out.errorText = String(ev.error?.message || ev.message || ev.error || 'OMP error').slice(0, 400);
    }
    return out;
  }
}
