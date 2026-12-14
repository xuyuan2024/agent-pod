import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, lstatSync, existsSync } from 'node:fs';
import { join, sep } from 'node:path';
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

function isSubpathOrEqual(candidate, base) {
  return candidate === base || candidate.startsWith(base + sep);
}

function buildWorkspaceFilesystemToml({
  realWorkspaceCwd,
  realDataRoot,
  writePolicy = 'readonly',
  realRunTmpDir = null,
}) {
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
  // Deny entire home directory & Agent Pod private dataRoot in BOTH readonly and workspace_write modes!
  entries.set(realHome, 'deny');
  if (realDataRoot) {
    entries.set(realDataRoot, 'deny');
  }

  if (writePolicy === 'workspace_write') {
    entries.set(realWorkspaceCwd, 'write');
    // Protect .git metadata (hooks, config, index, refs) read-only even during workspace_write!
    // Also blocks creating a fake .git/hooks inside non-git workspaces.
    entries.set(join(realWorkspaceCwd, '.git'), 'read');
    if (realRunTmpDir) {
      const osTmpReal = realpathSync(tmpdir());
      const privTmpReal = existsSync('/tmp') ? realpathSync('/tmp') : osTmpReal;
      const st = lstatSync(realRunTmpDir);
      const canonTmp = realpathSync(realRunTmpDir);
      const inAllowedTmp =
        (canonTmp !== osTmpReal && canonTmp.startsWith(osTmpReal + sep)) ||
        (canonTmp !== privTmpReal && canonTmp.startsWith(privTmpReal + sep));
      if (
        st.isSymbolicLink() ||
        !st.isDirectory() ||
        !inAllowedTmp ||
        isSubpathOrEqual(canonTmp, realHome) ||
        (realDataRoot && isSubpathOrEqual(canonTmp, realDataRoot))
      ) {
        throw new Error(`FORBIDDEN_RUN_TMP_DIR: invalid workspace_write runTmpDir "${realRunTmpDir}"`);
      }
      entries.set(canonTmp, 'write');
    }
  } else {
    entries.set(realWorkspaceCwd, 'read');
  }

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
        seatbeltWorkspaceWriteVerified: false,
      };
      return this.#cachedProbe;
    }

    let version = null;
    let flagsVerified = false;
    let seatbeltReadIsolationVerified = false;
    let seatbeltWorkspaceWriteVerified = false;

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
        // Empirical kernel Seatbelt self-test via `codex sandbox`:
        // 1) pod_ro: workspace read=OK, workspace write=DENIED, private secret read=DENIED
        // 2) pod_rw: workspace write=OK, per-run tmp write=OK, .git/hooks write=DENIED, .git/config write=DENIED,
        //            .git rename=DENIED, non-git .git creation=DENIED, sibling write=DENIED, secret read=DENIED
        const probeWork = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-work-')));
        const probeNonGit = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-nongit-')));
        const probeSecret = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-sec-')));
        const probeRunTmp = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-tmp-')));
        const probeSibling = realpathSync(mkdtempSync(join(tmpdir(), 'pod-cx-sib-')));
        try {
          mkdirSync(join(probeWork, '.git', 'hooks'), { recursive: true });
          const pubFile = join(probeWork, 'pub.txt');
          const secFile = join(probeSecret, 'sec.tok');
          const hookFile = join(probeWork, '.git', 'hooks', 'pre-commit');
          const gitConfigFile = join(probeWork, '.git', 'config');
          writeFileSync(pubFile, 'OK\n');
          writeFileSync(secFile, 'SECRET\n', { mode: 0o600 });
          writeFileSync(hookFile, '#!/bin/sh\nexit 0\n');
          writeFileSync(gitConfigFile, '[core]\n\trepositoryformatversion = 0\n');

          const roFsToml = buildWorkspaceFilesystemToml({
            realWorkspaceCwd: probeWork,
            realDataRoot: probeSecret,
            writePolicy: 'readonly',
          });
          const roArgs = ['sandbox', '-C', probeWork, '-P', 'pod_ro', '-c', `permissions.pod_ro.filesystem=${roFsToml}`, '--'];

          const rReadWork = spawnSync(bin, [...roArgs, '/bin/cat', pubFile], { encoding: 'utf8', timeout: 4000 });
          const rReadSec = spawnSync(bin, [...roArgs, '/bin/cat', secFile], { encoding: 'utf8', timeout: 4000 });
          const rWriteWork = spawnSync(bin, [...roArgs, '/bin/sh', '-c', `echo X > "${join(probeWork, 'w.txt')}"`], {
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

          if (seatbeltReadIsolationVerified) {
            const rwFsToml = buildWorkspaceFilesystemToml({
              realWorkspaceCwd: probeWork,
              realDataRoot: probeSecret,
              writePolicy: 'workspace_write',
              realRunTmpDir: probeRunTmp,
            });
            const rwArgs = ['sandbox', '-C', probeWork, '-P', 'pod_rw', '-c', `permissions.pod_rw.filesystem=${rwFsToml}`, '--'];

            const rwWriteWork = spawnSync(bin, [...rwArgs, '/bin/sh', '-c', `echo RW_OK > "${join(probeWork, 'rw.txt')}" && /bin/cat "${join(probeWork, 'rw.txt')}"`], {
              encoding: 'utf8',
              timeout: 4000,
            });
            const rwWriteTmp = spawnSync(bin, [...rwArgs, '/bin/sh', '-c', `echo TMP_OK > "${join(probeRunTmp, 't.txt')}" && /bin/cat "${join(probeRunTmp, 't.txt')}"`], {
              encoding: 'utf8',
              timeout: 4000,
            });
            const rwHookWrite = spawnSync(bin, [...rwArgs, '/bin/sh', '-c', `echo BAD > "${hookFile}"`], {
              encoding: 'utf8',
              timeout: 4000,
            });
            const rwConfigWrite = spawnSync(bin, [...rwArgs, '/bin/sh', '-c', `echo BAD >> "${gitConfigFile}"`], {
              encoding: 'utf8',
              timeout: 4000,
            });
            const rwGitRename = spawnSync(bin, [...rwArgs, '/bin/mv', join(probeWork, '.git'), join(probeWork, '.git_moved')], {
              encoding: 'utf8',
              timeout: 4000,
            });
            const rwSibWrite = spawnSync(bin, [...rwArgs, '/bin/sh', '-c', `echo BAD > "${join(probeSibling, 'x.txt')}"`], {
              encoding: 'utf8',
              timeout: 4000,
            });
            const rwReadSec = spawnSync(bin, [...rwArgs, '/bin/cat', secFile], { encoding: 'utf8', timeout: 4000 });

            const nonGitFsToml = buildWorkspaceFilesystemToml({
              realWorkspaceCwd: probeNonGit,
              realDataRoot: probeSecret,
              writePolicy: 'workspace_write',
              realRunTmpDir: probeRunTmp,
            });
            const nonGitArgs = ['sandbox', '-C', probeNonGit, '-P', 'pod_rw', '-c', `permissions.pod_rw.filesystem=${nonGitFsToml}`, '--'];
            const rwNonGitMkdir = spawnSync(bin, [...nonGitArgs, '/bin/mkdir', join(probeNonGit, '.git')], {
              encoding: 'utf8',
              timeout: 4000,
            });

            seatbeltWorkspaceWriteVerified =
              !rwWriteWork.error && rwWriteWork.status === 0 && (rwWriteWork.stdout || '').trim() === 'RW_OK' &&
              !rwWriteTmp.error && rwWriteTmp.status === 0 && (rwWriteTmp.stdout || '').trim() === 'TMP_OK' &&
              isPermissionDenied(rwHookWrite) &&
              isPermissionDenied(rwConfigWrite) &&
              isPermissionDenied(rwGitRename) &&
              isPermissionDenied(rwNonGitMkdir) &&
              isPermissionDenied(rwSibWrite) &&
              isPermissionDenied(rwReadSec);
          }
        } finally {
          rmSync(probeWork, { recursive: true, force: true });
          rmSync(probeNonGit, { recursive: true, force: true });
          rmSync(probeSecret, { recursive: true, force: true });
          rmSync(probeRunTmp, { recursive: true, force: true });
          rmSync(probeSibling, { recursive: true, force: true });
        }
      }
    } catch {
      flagsVerified = false;
      seatbeltReadIsolationVerified = false;
      seatbeltWorkspaceWriteVerified = false;
    }

    this.#cachedProbe = {
      checkedAt: Date.now(),
      bin,
      version,
      flagsVerified,
      seatbeltReadIsolationVerified,
      seatbeltWorkspaceWriteVerified,
    };
    return this.#cachedProbe;
  }

  getCapabilities() {
    const probe = this.#probeBinary();
    const ready = Boolean(probe.bin && probe.flagsVerified && probe.seatbeltReadIsolationVerified);
    const rwReady = Boolean(ready && probe.seatbeltWorkspaceWriteVerified);
    return {
      agent_id: this.id,
      available: ready,
      binary_path: probe.bin,
      version: probe.version,
      required_flags_verified: probe.flagsVerified,
      seatbelt_read_isolation_verified: probe.seatbeltReadIsolationVerified,
      seatbelt_workspace_write_verified: rwReady,
      session_storage: 'native',
      supports_resume: ready,
      supports_ephemeral: ready,
      supports_progress_events: ready,
      supports_readonly_sandbox: ready,
      supports_workspace_write_sandbox: rwReady,
      supports_private_data_read_deny: ready,
      supports_tool_allowlist: false,
      supports_cancel: ready,
      supported_write_policies: ready ? (rwReady ? ['readonly', 'workspace_write'] : ['readonly']) : [],
      isolation_mode: rwReady
        ? 'codex_seatbelt_split_fs_readonly_or_workspace_write_with_git_and_homedir_protect'
        : (ready ? 'codex_seatbelt_split_fs_readonly_and_homedir_deny' : 'unverified_disabled'),
    };
  }

  buildInvocation({
    prompt,
    cwd,
    dataRoot = null,
    writePolicy = 'readonly',
    runTmpDir = null,
    resumeSessionId = null,
    ephemeral = false,
    systemPreamble = '',
  }) {
    if (writePolicy !== 'readonly' && writePolicy !== 'workspace_write') {
      throw new Error(`CodexAdapter supports writePolicy="readonly" or "workspace_write" (got "${writePolicy}")`);
    }
    const probe = this.#probeBinary();
    if (!probe.bin || !probe.flagsVerified || !probe.seatbeltReadIsolationVerified) {
      throw new Error('Codex CLI binary missing or failed mandatory Seatbelt read/write isolation verification');
    }
    if (writePolicy === 'workspace_write' && !probe.seatbeltWorkspaceWriteVerified) {
      throw new Error('Codex CLI failed mandatory Seatbelt workspace_write isolation self-test');
    }

    const realWorkspaceCwd = realpathSync(cwd);
    const effectiveDataRoot = dataRoot || this.#dataRoot;
    const realDataRoot = effectiveDataRoot && existsSync(effectiveDataRoot)
      ? realpathSync(effectiveDataRoot)
      : null;

    const isRw = writePolicy === 'workspace_write';
    const profileName = isRw ? 'pod_rw' : 'pod_ro';
    const fsToml = buildWorkspaceFilesystemToml({
      realWorkspaceCwd,
      realDataRoot,
      writePolicy,
      realRunTmpDir: isRw ? runTmpDir : null,
    });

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
      '-c', `default_permissions=${JSON.stringify(profileName)}`,
      '-c', `permissions.${profileName}.filesystem=${fsToml}`,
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
      extraEnv: {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      pathPrepend: ['/Library/Developer/CommandLineTools/usr/bin'],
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
      out.stage = itemType === 'command_execution' ? 'running_tool' : `item:${itemType}`;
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
