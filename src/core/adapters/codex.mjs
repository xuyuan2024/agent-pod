import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { resolveExecutable } from './base.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIRED_EXEC_FLAGS = [
  '--config',
  '--ignore-user-config',
  '--ignore-rules',
  '--disable',
  '--ephemeral',
  '--json',
];

function buildReadOnlyFilesystemToml({ realWorkspaceCwd, realDataRoot }) {
  const realHome = realpathSync(homedir());
  const entries = new Map([
    [':minimal', 'read'],
    ['/opt/homebrew', 'read'],
    ['/usr/local', 'read'],
  ]);
  for (const optDir of ['/Library/Developer', '/Applications/Xcode.app']) {
    if (existsSync(optDir)) {
      entries.set(optDir, 'read');
    }
  }
  // Deny entire home directory & Agent Pod private dataRoot, while granting read-only access to the exact approved workspace!
  entries.set(realHome, 'deny');
  if (realDataRoot) {
    entries.set(realDataRoot, 'deny');
  }
  entries.set(realWorkspaceCwd, 'read');

  const pairs = [];
  for (const [p, access] of entries.entries()) {
    pairs.push(`${JSON.stringify(p)}=${JSON.stringify(access)}`);
  }
  return `{${pairs.join(', ')}}`;
}

export class CodexAdapter {
  id = 'codex';
  displayName = 'OpenAI Codex CLI';
  #cachedProbe = null;
  #dataRoot = null;

  constructor({ dataRoot = null } = {}) {
    this.#dataRoot = dataRoot;
  }

  #probeBinary() {
    if (this.#cachedProbe && Date.now() - this.#cachedProbe.checkedAt < 60000) {
      return this.#cachedProbe;
    }
    const bin = resolveExecutable('codex');
    if (!bin) {
      this.#cachedProbe = {
        checkedAt: Date.now(),
        bin: null,
        version: null,
        flagsVerified: false,
        seatbeltReadIsolationVerified: false,
      };
      return this.#cachedProbe;
    }

    let version = null;
    let flagsVerified = false;
    let seatbeltReadIsolationVerified = false;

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

      if (flagsVerified) {
        // Empirical 50ms kernel Seatbelt self-test via `codex sandbox`:
        // Verifies workspace read=OK, workspace write=DENIED, and private secret read=DENIED!
        const probeWork = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-work-')));
        const probeSecret = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-sec-')));
        try {
          const pubFile = join(probeWork, 'pub.txt');
          const secFile = join(probeSecret, 'sec.tok');
          writeFileSync(pubFile, 'OK\n');
          writeFileSync(secFile, 'SECRET\n', { mode: 0o600 });

          const fsToml = buildReadOnlyFilesystemToml({
            realWorkspaceCwd: probeWork,
            realDataRoot: probeSecret,
          });
          const sbArgs = ['sandbox', '-C', probeWork, '-P', 'pod_ro', '-c', `permissions.pod_ro.filesystem=${fsToml}`, '--'];

          const rReadWork = spawnSync(bin, [...sbArgs, '/bin/cat', pubFile], { encoding: 'utf8', timeout: 4000 });
          const rReadSec = spawnSync(bin, [...sbArgs, '/bin/cat', secFile], { encoding: 'utf8', timeout: 4000 });
          const rWriteWork = spawnSync(bin, [...sbArgs, '/bin/sh', '-c', `echo X > "${join(probeWork, 'w.txt')}"`], {
            encoding: 'utf8',
            timeout: 4000,
          });

          const isPermissionDenied = (res) =>
            !res.error &&
            res.signal === null &&
            typeof res.status === 'number' &&
            res.status !== 0 &&
            /operation not permitted|permission denied/i.test(String(res.stderr || ''));

          seatbeltReadIsolationVerified =
            !rReadWork.error &&
            rReadWork.signal === null &&
            rReadWork.status === 0 &&
            (rReadWork.stdout || '').trim() === 'OK' &&
            isPermissionDenied(rReadSec) &&
            isPermissionDenied(rWriteWork);
        } finally {
          rmSync(probeWork, { recursive: true, force: true });
          rmSync(probeSecret, { recursive: true, force: true });
        }
      }
    } catch {
      flagsVerified = false;
      seatbeltReadIsolationVerified = false;
    }

    this.#cachedProbe = {
      checkedAt: Date.now(),
      bin,
      version,
      flagsVerified,
      seatbeltReadIsolationVerified,
    };
    return this.#cachedProbe;
  }

  getCapabilities() {
    const probe = this.#probeBinary();
    const ready = Boolean(probe.bin && probe.flagsVerified && probe.seatbeltReadIsolationVerified);
    return {
      agent_id: this.id,
      available: ready,
      binary_path: probe.bin,
      version: probe.version,
      required_flags_verified: probe.flagsVerified,
      seatbelt_read_isolation_verified: probe.seatbeltReadIsolationVerified,
      session_storage: 'native',
      supports_resume: ready,
      supports_ephemeral: ready,
      supports_progress_events: ready,
      supports_readonly_sandbox: ready,
      supports_private_data_read_deny: ready,
      supports_tool_allowlist: false,
      supports_cancel: ready,
      supported_write_policies: ready ? ['readonly'] : [],
      isolation_mode: ready ? 'codex_seatbelt_split_fs_readonly_and_homedir_deny' : 'unverified_disabled',
    };
  }

  buildInvocation({
    prompt,
    cwd,
    dataRoot = null,
    writePolicy = 'readonly',
    resumeSessionId = null,
    ephemeral = false,
    systemPreamble = '',
  }) {
    if (writePolicy !== 'readonly') {
      throw new Error(`CodexAdapter Phase 1 enforces writePolicy="readonly" (got "${writePolicy}")`);
    }
    const probe = this.#probeBinary();
    if (!probe.bin || !probe.flagsVerified || !probe.seatbeltReadIsolationVerified) {
      throw new Error('Codex CLI binary missing or failed mandatory Seatbelt read/write isolation verification');
    }

    const realWorkspaceCwd = realpathSync(cwd);
    const effectiveDataRoot = dataRoot || this.#dataRoot;
    const realDataRoot = effectiveDataRoot && existsSync(effectiveDataRoot)
      ? realpathSync(effectiveDataRoot)
      : null;

    const fsToml = buildReadOnlyFilesystemToml({ realWorkspaceCwd, realDataRoot });

    const args = [
      'exec',
      '--json',
      '--ignore-user-config',
      '--ignore-rules',
      '--disable', 'apps',
      '--disable', 'plugins',
      '--disable', 'hooks',
      '--disable', 'memories',
      '-c', 'approval_policy="never"',
      '-c', 'default_permissions="pod_ro"',
      '-c', `permissions.pod_ro.filesystem=${fsToml}`,
      '--skip-git-repo-check',
      '-C', realWorkspaceCwd,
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
      cwd: realWorkspaceCwd,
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
      out.turnCompleted = true;
      out.usage = ev.usage || null;
    } else if (ev.type === 'turn.failed') {
      out.turnFailed = true;
      out.errorText = (ev.message || ev.error?.message || JSON.stringify(ev)).slice(0, 400);
    } else if (ev.type === 'error') {
      out.errorText = (ev.message || ev.error?.message || JSON.stringify(ev)).slice(0, 400);
    }
    return out;
  }
}
