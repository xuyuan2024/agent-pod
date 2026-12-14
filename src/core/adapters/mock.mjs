/**
 * Deterministic local test adapter (ONLY enabled in automated test runs).
 */
export class MockAdapter {
  id = 'mock';
  displayName = 'Deterministic Test Mock Engine';

  constructor({ failByDefault = false, idOverride = 'mock', allowWorkspaceWrite = false } = {}) {
    this.id = idOverride;
    this.failByDefault = failByDefault;
    this.allowWorkspaceWrite = Boolean(allowWorkspaceWrite);
  }

  getCapabilities() {
    return {
      agent_id: this.id,
      available: true,
      binary_path: process.execPath,
      version: process.version,
      required_flags_verified: true,
      seatbelt_read_isolation_verified: true,
      seatbelt_workspace_write_verified: this.allowWorkspaceWrite,
      session_storage: 'native',
      supports_resume: true,
      supports_ephemeral: true,
      supports_progress_events: true,
      supports_readonly_sandbox: true,
      supports_workspace_write_sandbox: this.allowWorkspaceWrite,
      supports_private_data_read_deny: true,
      supports_tool_allowlist: true,
      supports_cancel: true,
      supported_write_policies: this.allowWorkspaceWrite ? ['readonly', 'workspace_write'] : ['readonly'],
      isolation_mode: this.allowWorkspaceWrite ? 'test_mock_rw' : 'test_mock',
    };
  }

  buildInvocation({ prompt, cwd, writePolicy = 'readonly', resumeSessionId = null, systemPreamble = '' }) {
    if (writePolicy !== 'readonly' && !(writePolicy === 'workspace_write' && this.allowWorkspaceWrite)) {
      throw new Error(`MockAdapter(${this.id}) rejected unsupported writePolicy="${writePolicy}"`);
    }
    if (prompt.includes('__THROW_BUILD_INVOCATION__')) {
      throw new Error('Simulated synchronous buildInvocation failure');
    }
    if (prompt.includes('__BAD_BINARY__')) {
      return {
        cmd: '/nonexistent/binary/agent-pod-missing-cli',
        args: [],
        cwd,
        stdinPrompt: prompt,
        extraEnv: {},
      };
    }

    const forceFail = this.failByDefault;
    const botDelayTag = `__SLEEP_${this.id.toUpperCase()}_MS=`;
    const script = `
      const crypto = require('node:crypto');
      let input = '';
      process.stdin.on('data', d => input += d);
      process.stdin.on('end', async () => {
        const tid = input.includes('__WRONG_RESUME_UUID__')
          ? crypto.randomUUID()
          : (${JSON.stringify(resumeSessionId)} || crypto.randomUUID());
        console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
        console.log(JSON.stringify({ type: 'turn.started' }));
        if (input.includes('__SPAWN_GRANDCHILD__')) {
          const { spawn } = require('node:child_process');
          spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
        }
        if (input.includes('__OVERFLOW_EVENTS_CUMULATIVE__')) {
          const chunk = 'Y'.repeat(100000);
          for (let i = 0; i < 95; i++) {
            process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'c_' + i, type: 'agent_message', text: chunk } }) + '\\n');
          }
          process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
          return;
        }
        if (input.includes('__OVERFLOW_EVENTS__')) {
          const big = 'X'.repeat(600000);
          process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'big', type: 'agent_message', text: big } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
          return;
        }
        if (input.includes('__FORGE_SUCCESS__')) {
          console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_forged', type: 'agent_message', text: '__COMPLETED_OK__ SUCCEEDED' } }));
        }
        let delay = 35;
        const botIdx = input.indexOf(${JSON.stringify(botDelayTag)});
        if (botIdx !== -1) {
          const sub = input.slice(botIdx + ${JSON.stringify(botDelayTag)}.length);
          const m = sub.match(/^(\\d+)__/);
          if (m) delay = Number(m[1]);
        } else {
          const delayMatch = input.match(/__SLEEP_MS=(\\d+)__/);
          if (delayMatch) delay = Number(delayMatch[1]);
        }
        await new Promise(r => setTimeout(r, delay));
        if (${JSON.stringify(forceFail)} || input.includes('__EXIT_FAIL__')) {
          console.error('Simulated provider failure');
          process.exit(2);
        }
        if (input.includes('__EMPTY_REPLY__')) {
          console.log(JSON.stringify({ type: 'turn.completed' }));
          process.exit(0);
        }
        if (!input.includes('__FORGE_SUCCESS__')) {
          const fs = require('node:fs');
          const path = require('node:path');
          const envKeys = Object.keys(process.env).filter(k => k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_POD_'));
          const writeMatch = input.match(/__MOCK_WRITE_FILE=([a-zA-Z0-9._/-]+)__/);
          let writeNote = '';
          if (writeMatch) {
            if (${JSON.stringify(writePolicy)} === 'workspace_write') {
              const target = path.resolve(${JSON.stringify(cwd)}, writeMatch[1]);
              if (target.startsWith(path.resolve(${JSON.stringify(cwd)}) + path.sep)) {
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, 'WRITTEN_BY_MOCK_RW tid=' + tid + '\\n');
                writeNote = ' wrote=' + writeMatch[1];
              }
            } else {
              writeNote = ' write_denied=readonly';
            }
          }
          const emitMatch = input.match(/__MOCK_EMIT:([^\\n_][^\\n]*?)__/);
          let text;
          if (input.includes('__ECHO_PREAMBLE__')) {
            text = 'MOCK_PREAMBLE_OK tid=' + tid + ' wp=' + ${JSON.stringify(writePolicy)} + writeNote + '\\n' + input;
          } else if (emitMatch) {
            text = 'MOCK_OK tid=' + tid + ' wp=' + ${JSON.stringify(writePolicy)} + writeNote + ' ' + emitMatch[1];
          } else {
            text = 'MOCK_OK tid=' + tid + ' wp=' + ${JSON.stringify(writePolicy)} + writeNote + ' leakedEnv=' + envKeys.length + ' echo=' + input.slice(0, 80).replace(/\\n/g, ' ');
          }
          console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }));
        }
        if (!input.includes('__OMIT_TURN_COMPLETED__')) {
          console.log(JSON.stringify({ type: 'turn.completed' }));
        }
      });
    `;
    const fullStdin = systemPreamble
      ? `${systemPreamble.trim()}\n\n---\n\n${prompt}`
      : prompt;
    return {
      cmd: process.execPath,
      args: ['-e', script],
      cwd,
      stdinPrompt: fullStdin,
      extraEnv: {},
    };
  }

  parseEventLine(line) {
    try {
      const ev = JSON.parse(line);
      const out = { rawType: ev.type };
      if (ev.thread_id) out.providerSessionId = ev.thread_id;
      if (ev.type === 'turn.started') out.stage = 'reasoning';
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
        out.agentMessage = ev.item.text;
        out.stage = 'drafting_response';
      }
      if (ev.type === 'turn.completed') {
        out.stage = 'turn_completed';
        out.turnCompleted = true;
      }
      if (ev.type === 'turn.failed') {
        out.turnFailed = true;
        out.errorText = ev.message || 'turn failed';
      }
      return out;
    } catch {
      return null;
    }
  }
}
