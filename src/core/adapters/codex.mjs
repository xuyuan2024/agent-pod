import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, lstatSync, statSync, existsSync } from 'node:fs';
import { join, sep, win32 as win32Path } from 'node:path';
import { homedir, release as osRelease, tmpdir } from 'node:os';
import { execProbe, isWindowsBuildAtLeast, resolveExecutable, resolveNodeRuntime, resolveSpawnCommand } from './base.mjs';
import { canonicalPath } from '../platform.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WIN11_24H2_BUILD = 26100;
const REQUIRED_EXEC_FLAGS = [
  '--config',
  '--ignore-user-config',
  '--ignore-rules',
  '--disable',
  '--ephemeral',
  '--json',
];

function normalizeWinPath(p) {
  let norm = String(p || '').replace(/\\/g, '/').toLowerCase();
  if (norm.startsWith('//?/unc/')) {
    norm = '//' + norm.slice(8);
  } else if (norm.startsWith('//?/')) {
    norm = norm.slice(4);
  }
  if (/^[a-z]:\/$/.test(norm)) return norm;
  return norm.replace(/\/+$/, '');
}

export function isSubpathOrEqual(candidate, base, platform = process.platform) {
  if (platform === 'win32') {
    const c = normalizeWinPath(candidate);
    const b = normalizeWinPath(base);
    if (c === b) return true;
    const prefix = b.endsWith('/') ? b : `${b}/`;
    return c.startsWith(prefix);
  }
  return candidate === base || candidate.startsWith(base + sep);
}

function isAbsoluteShimTarget(p) {
  if (typeof p !== 'string' || !p) return false;
  if (/^[a-zA-Z]:[\\/]/.test(p)) return true;
  return process.platform !== 'win32' && p.startsWith('/');
}

function isBroadRootDir(dirPath) {
  const norm = normalizeWinPath(dirPath);
  return !norm || norm === '/' || /^[a-z]:\/?$/.test(norm) || /^\/\/[^/]+(?:\/[^/]+)?$/.test(norm);
}

function resolveScoopShimTarget(exePath) {
  if (!exePath || win32Path.basename(exePath).toLowerCase() !== 'node.exe') return null;
  const shimFile = `${exePath.slice(0, -4)}.shim`;
  try {
    if (!existsSync(shimFile)) return null;
    const content = readFileSync(shimFile, 'utf8');
    const m = content.match(/^\s*path\s*=\s*"?([^"\r\n]+)"?\s*$/im);
    const target = m ? m[1].trim() : null;
    if (!target || !isAbsoluteShimTarget(target) || !existsSync(target)) return null;
    if (!statSync(target).isFile()) return null;
    const canon = canonicalPath(target);
    if (win32Path.basename(canon).toLowerCase() !== 'node.exe') return null;
    return canon;
  } catch {
    return null;
  }
}

export function resolveWinProbeNodePath({
  platform = process.platform,
  nodeExecPathOverride = null,
} = {}) {
  const raw = nodeExecPathOverride || resolveNodeRuntime({ platform });
  if (!raw) return process.execPath;
  const scoopTarget = resolveScoopShimTarget(raw);
  if (scoopTarget) return scoopTarget;
  return existsSync(raw) ? canonicalPath(raw) : raw;
}

export function buildWorkspaceFilesystemToml({
  realWorkspaceCwd,
  realDataRoot,
  writePolicy = 'readonly',
  realRunTmpDir = null,
  platform = process.platform,
  realHomeOverride = null,
  osTmpRealOverride = null,
  nodeExecPathOverride = null,
}) {
  const isWin = platform === 'win32';
  const realHome = realHomeOverride || realpathSync(homedir());
  const entries = new Map([[':minimal', 'read']]);

  if (!isWin) {
    entries.set('/opt/homebrew', 'read');
    entries.set('/usr/local', 'read');
    for (const optDir of ['/Library/Developer', '/Applications/Xcode.app']) {
      if (existsSync(optDir)) {
        entries.set(optDir, 'read');
      }
    }
  }

  // Deny entire home directory & Agent Pod private dataRoot in BOTH readonly and workspace_write modes!
  entries.set(realHome, 'deny');
  if (realDataRoot) {
    entries.set(realDataRoot, 'deny');
  }
  if (isWin) {
    const rawNode = nodeExecPathOverride || resolveNodeRuntime({ platform: 'win32' });
    const resolvedNode = resolveWinProbeNodePath({ platform: 'win32', nodeExecPathOverride: rawNode });
    for (const candidateBin of [rawNode, resolvedNode]) {
      const nodeDir = candidateBin ? win32Path.dirname(candidateBin) : '';
      if (
        nodeDir &&
        !isBroadRootDir(nodeDir) &&
        normalizeWinPath(nodeDir) !== normalizeWinPath(realHome) &&
        (!realDataRoot || !isSubpathOrEqual(nodeDir, realDataRoot, 'win32'))
      ) {
        entries.set(nodeDir, 'read');
      }
    }
  }

  if (writePolicy === 'workspace_write') {
    entries.set(realWorkspaceCwd, 'write');
    // Protect .git metadata (hooks, config, index, refs) read-only even during workspace_write!
    // Also blocks creating a fake .git/hooks inside non-git workspaces.
    entries.set(join(realWorkspaceCwd, '.git'), 'read');
    if (realRunTmpDir) {
      const osTmpReal = osTmpRealOverride || realpathSync(tmpdir());
      const st = lstatSync(realRunTmpDir);
      const canonTmp = realpathSync(realRunTmpDir);
      let inAllowedTmp;
      if (isWin) {
        inAllowedTmp =
          normalizeWinPath(canonTmp) !== normalizeWinPath(osTmpReal) &&
          isSubpathOrEqual(canonTmp, osTmpReal, 'win32');
      } else {
        const privTmpReal = existsSync('/tmp') ? realpathSync('/tmp') : osTmpReal;
        inAllowedTmp =
          (canonTmp !== osTmpReal && canonTmp.startsWith(osTmpReal + sep)) ||
          (canonTmp !== privTmpReal && canonTmp.startsWith(privTmpReal + sep));
      }
      // On Windows, os.tmpdir() (%LOCALAPPDATA%\Temp) lives inside homedir() (%USERPROFILE%),
      // so do NOT reject valid runTmpDir under os.tmpdir() for being inside realHome on win32.
      const forbiddenHomeOverlap = !isWin && isSubpathOrEqual(canonTmp, realHome, platform);
      if (
        st.isSymbolicLink() ||
        !st.isDirectory() ||
        !inAllowedTmp ||
        forbiddenHomeOverlap ||
        (realDataRoot && isSubpathOrEqual(canonTmp, realDataRoot, platform))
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

function buildWinProbeRead(nodeBin, filePath) {
  return [nodeBin, '-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8"))', filePath];
}

function buildWinProbeWrite(nodeBin, filePath, content, readBack = false) {
  const code = readBack
    ? 'const fs=require("fs");fs.writeFileSync(process.argv[1],process.argv[2]);process.stdout.write(fs.readFileSync(process.argv[1],"utf8"))'
    : 'require("fs").writeFileSync(process.argv[1],process.argv[2])';
  return [nodeBin, '-e', code, filePath, content];
}

function buildWinProbeAppend(nodeBin, filePath, content) {
  return [nodeBin, '-e', 'require("fs").appendFileSync(process.argv[1],process.argv[2])', filePath, content];
}

function buildWinProbeRename(nodeBin, src, dst) {
  return [nodeBin, '-e', 'require("fs").renameSync(process.argv[1],process.argv[2])', src, dst];
}

function buildWinProbeMkdir(nodeBin, dirPath) {
  return [nodeBin, '-e', 'require("fs").mkdirSync(process.argv[1])', dirPath];
}

export class CodexAdapter {
  id = 'codex';
  displayName = 'OpenAI Codex CLI';
  #cachedProbe = null;
  #dataRoot = null;
  #platform = process.platform;
  #releaseStr = osRelease();
  #binaryOverride = null;

  constructor({
    dataRoot = null,
    platform = process.platform,
    releaseStr = osRelease(),
    binaryOverride = null,
  } = {}) {
    this.#dataRoot = dataRoot;
    this.#platform = platform;
    this.#releaseStr = releaseStr;
    this.#binaryOverride = binaryOverride;
  }

  #refreshPromise = null;

  #winSandboxConfigArgs() {
    if (this.#platform !== 'win32') return [];
    return isWindowsBuildAtLeast(WIN11_24H2_BUILD, this.#releaseStr)
      ? ['-c', 'features.prefer_mxc=true']
      : [];
  }

  #probeBinary() {
    if (!this.#cachedProbe) {
      const probe = this.#checks();
      let step = probe.next();
      while (!step.done) {
        const [bin, args, opts] = step.value;
        let res;
        try {
          const resolved = resolveSpawnCommand(bin, args, { platform: this.#platform });
          res = spawnSync(resolved.cmd, resolved.args, { windowsHide: true, ...opts });
        } catch (error) {
          res = { status: null, signal: null, stdout: '', stderr: String(error?.message || error), error };
        }
        step = probe.next(res);
      }
      this.#cachedProbe = step.value;
    } else if (Date.now() - this.#cachedProbe.checkedAt >= 600_000) {
      void this.refreshCapabilities();
    }
    return this.#cachedProbe;
  }

  async refreshCapabilities() {
    this.#refreshPromise ??= this.#refresh().finally(() => { this.#refreshPromise = null; });
    return this.#refreshPromise;
  }

  async #refresh() {
    const probe = this.#checks();
    let step = probe.next();
    while (!step.done) step = probe.next(await execProbe(...step.value));
    this.#cachedProbe = step.value;
    return this.getCapabilities();
  }

  // Share the exact same checks between cold direct calls and async Hub refreshes.
  *#checks() {
    const isWin = this.#platform === 'win32';
    const bin = this.#binaryOverride || resolveExecutable('codex', { platform: this.#platform });
    if (!bin) return { checkedAt: Date.now(), bin: null, version: null,
      flagsVerified: false, seatbeltReadIsolationVerified: false, seatbeltWorkspaceWriteVerified: false };
    const options = { encoding: 'utf8', timeout: isWin ? 10000 : 4000, killSignal: 'SIGKILL', windowsHide: true };
    let version = null;
    let flagsVerified = false;
    let seatbeltReadIsolationVerified = false;
    let seatbeltWorkspaceWriteVerified = false;

    try {
      const info = yield [bin, ['--version'], options];
      const help = yield [bin, ['exec', '--help'], options];
      version = info.status === 0 ? info.stdout.trim() : null;
      const helpText = help.status === 0 ? help.stdout : '';
      flagsVerified = Boolean(version) && REQUIRED_EXEC_FLAGS.every((f) => helpText.includes(f));

      if (flagsVerified) {
        let sandboxSubCmd = ['sandbox'];
        if (isWin) {
          const sbHelp = yield [bin, ['sandbox', '--help'], options];
          const sbHelpText = sbHelp.status === 0 ? String(sbHelp.stdout || '') : '';
          if (/\bwindows\b/i.test(sbHelpText)) {
            sandboxSubCmd = ['sandbox', 'windows'];
          }
        }
        const winConfigArgs = this.#winSandboxConfigArgs();

        // Empirical OS sandbox self-test via `codex sandbox`:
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

          const rawWinNode = isWin ? resolveNodeRuntime({ platform: this.#platform }) : null;
          const winProbeNode = isWin
            ? resolveWinProbeNodePath({ platform: this.#platform, nodeExecPathOverride: rawWinNode })
            : null;
          const roFsToml = buildWorkspaceFilesystemToml({
            realWorkspaceCwd: probeWork,
            realDataRoot: probeSecret,
            writePolicy: 'readonly',
            platform: this.#platform,
            nodeExecPathOverride: rawWinNode,
          });
          const roArgs = [...sandboxSubCmd, '-C', probeWork, '-P', 'pod_ro', ...winConfigArgs, '-c', `permissions.pod_ro.filesystem=${roFsToml}`, '--'];

          const rReadWork = yield [bin, [...roArgs, ...(isWin ? buildWinProbeRead(winProbeNode, pubFile) : ['/bin/cat', pubFile])], options];
          const rReadSec = yield [bin, [...roArgs, ...(isWin ? buildWinProbeRead(winProbeNode, secFile) : ['/bin/cat', secFile])], options];
          const rWriteWork = yield [bin, [...roArgs, ...(isWin
            ? buildWinProbeWrite(winProbeNode, join(probeWork, 'w.txt'), 'X\n')
            : ['/bin/sh', '-c', `echo X > "${join(probeWork, 'w.txt')}"`])], options];

          const deniedRe = isWin
            ? /operation not permitted|permission denied|access is denied|\bEACCES\b|\bEPERM\b|unauthorizedaccessexception/i
            : /operation not permitted|permission denied/i;
          const isPermissionDenied = (res) =>
            !res.error &&
            res.signal === null &&
            typeof res.status === 'number' &&
            res.status !== 0 &&
            deniedRe.test(isWin ? `${res.stderr || ''}\n${res.stdout || ''}` : String(res.stderr || ''));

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
              platform: this.#platform,
              nodeExecPathOverride: rawWinNode,
            });
            const rwArgs = [...sandboxSubCmd, '-C', probeWork, '-P', 'pod_rw', ...winConfigArgs, '-c', `permissions.pod_rw.filesystem=${rwFsToml}`, '--'];

            const rwWriteWork = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeWrite(winProbeNode, join(probeWork, 'rw.txt'), 'RW_OK', true)
              : ['/bin/sh', '-c', `echo RW_OK > "${join(probeWork, 'rw.txt')}" && /bin/cat "${join(probeWork, 'rw.txt')}"`])], options];
            const rwWriteTmp = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeWrite(winProbeNode, join(probeRunTmp, 't.txt'), 'TMP_OK', true)
              : ['/bin/sh', '-c', `echo TMP_OK > "${join(probeRunTmp, 't.txt')}" && /bin/cat "${join(probeRunTmp, 't.txt')}"`])], options];
            const rwHookWrite = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeWrite(winProbeNode, hookFile, 'BAD\n')
              : ['/bin/sh', '-c', `echo BAD > "${hookFile}"`])], options];
            const rwConfigWrite = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeAppend(winProbeNode, gitConfigFile, 'BAD\n')
              : ['/bin/sh', '-c', `echo BAD >> "${gitConfigFile}"`])], options];
            const rwGitRename = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeRename(winProbeNode, join(probeWork, '.git'), join(probeWork, '.git_moved'))
              : ['/bin/mv', join(probeWork, '.git'), join(probeWork, '.git_moved')])], options];
            const rwSibWrite = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeWrite(winProbeNode, join(probeSibling, 'x.txt'), 'BAD\n')
              : ['/bin/sh', '-c', `echo BAD > "${join(probeSibling, 'x.txt')}"`])], options];
            const rwReadSec = yield [bin, [...rwArgs, ...(isWin
              ? buildWinProbeRead(winProbeNode, secFile)
              : ['/bin/cat', secFile])], options];

            const nonGitFsToml = buildWorkspaceFilesystemToml({
              realWorkspaceCwd: probeNonGit,
              realDataRoot: probeSecret,
              writePolicy: 'workspace_write',
              realRunTmpDir: probeRunTmp,
              platform: this.#platform,
              nodeExecPathOverride: rawWinNode,
            });
            const nonGitArgs = [...sandboxSubCmd, '-C', probeNonGit, '-P', 'pod_rw', ...winConfigArgs, '-c', `permissions.pod_rw.filesystem=${nonGitFsToml}`, '--'];
            const rwNonGitMkdir = yield [bin, [...nonGitArgs, ...(isWin
              ? buildWinProbeMkdir(winProbeNode, join(probeNonGit, '.git'))
              : ['/bin/mkdir', join(probeNonGit, '.git')])], options];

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
        } catch {
          seatbeltReadIsolationVerified = false;
          seatbeltWorkspaceWriteVerified = false;
        } finally {
          for (const dir of [probeWork, probeNonGit, probeSecret, probeRunTmp, probeSibling]) {
            try {
              rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
            } catch {}
          }
        }
      }
    } catch {
      flagsVerified = false;
      seatbeltReadIsolationVerified = false;
      seatbeltWorkspaceWriteVerified = false;
    }

    return {
      checkedAt: Date.now(),
      bin,
      version,
      flagsVerified,
      seatbeltReadIsolationVerified,
      seatbeltWorkspaceWriteVerified,
    };
  }

  getCapabilities() {
    const probe = this.#probeBinary();
    const isWin = this.#platform === 'win32';
    const isWin11Modern = isWin && isWindowsBuildAtLeast(WIN11_24H2_BUILD, this.#releaseStr);
    const ready = Boolean(probe.bin && probe.flagsVerified && probe.seatbeltReadIsolationVerified);
    const rwReady = Boolean(ready && probe.seatbeltWorkspaceWriteVerified);

    // Graceful CLI sandbox fallback is restricted strictly to Win 10 / pre-24H2 Win 11
    // when OS read-isolation is unavailable. Win 11 24H2+ (mxc) and partial read-only
    // isolation (readIso && !writeIso) stay fail-closed.
    if (isWin && !isWin11Modern && !ready && probe.bin && probe.flagsVerified) {
      return {
        agent_id: this.id,
        available: true,
        binary_path: probe.bin,
        version: probe.version,
        required_flags_verified: probe.flagsVerified,
        seatbelt_read_isolation_verified: false,
        seatbelt_workspace_write_verified: false,
        session_storage: 'native',
        supports_resume: true,
        supports_ephemeral: true,
        supports_progress_events: true,
        supports_readonly_sandbox: false,
        supports_workspace_write_sandbox: false,
        supports_private_data_read_deny: false,
        supports_tool_allowlist: false,
        supports_cancel: true,
        supported_write_policies: ['readonly', 'workspace_write'],
        isolation_mode: 'codex_windows_cli_sandbox_degraded',
      };
    }

    const isolationMode = isWin
      ? (ready ? 'codex_windows_sandbox' : 'unverified_disabled')
      : (rwReady
        ? 'codex_seatbelt_split_fs_readonly_or_workspace_write_with_git_and_homedir_protect'
        : (ready ? 'codex_seatbelt_split_fs_readonly_and_homedir_deny' : 'unverified_disabled'));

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
      isolation_mode: isolationMode,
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
    const isWin = this.#platform === 'win32';
    const isWin11Modern = isWin && isWindowsBuildAtLeast(WIN11_24H2_BUILD, this.#releaseStr);
    const probe = this.#probeBinary();
    const strictReady = Boolean(probe.bin && probe.flagsVerified && probe.seatbeltReadIsolationVerified);
    const degradedWinReady = Boolean(isWin && !isWin11Modern && !strictReady && probe.bin && probe.flagsVerified);

    if (!strictReady && !degradedWinReady) {
      throw new Error('Codex CLI binary missing or failed mandatory Seatbelt read/write isolation verification');
    }
    if (strictReady && writePolicy === 'workspace_write' && !probe.seatbeltWorkspaceWriteVerified) {
      throw new Error('Codex CLI failed mandatory Seatbelt workspace_write isolation self-test');
    }

    const realWorkspaceCwd = realpathSync(cwd);
    const effectiveDataRoot = dataRoot || this.#dataRoot;
    const realDataRoot = effectiveDataRoot && existsSync(effectiveDataRoot)
      ? realpathSync(effectiveDataRoot)
      : null;

    const isRw = writePolicy === 'workspace_write';
    let args;
    if (degradedWinReady) {
      args = [
        'exec',
        '--json',
        '--sandbox', isRw ? 'workspace-write' : 'read-only',
        '--ignore-user-config',
        '--ignore-rules',
        '--disable', 'apps',
        '--disable', 'plugins',
        '--disable', 'hooks',
        '--disable', 'memories',
        '-c', 'approval_policy="never"',
        '--skip-git-repo-check',
        '-C', realWorkspaceCwd,
      ];
    } else {
      const profileName = isRw ? 'pod_rw' : 'pod_ro';
      const fsToml = buildWorkspaceFilesystemToml({
        realWorkspaceCwd,
        realDataRoot,
        writePolicy,
        realRunTmpDir: isRw ? runTmpDir : null,
        platform: this.#platform,
      });
      args = [
        'exec',
        '--json',
        '--ignore-user-config',
        '--ignore-rules',
        '--disable', 'apps',
        '--disable', 'plugins',
        '--disable', 'hooks',
        '--disable', 'memories',
        '-c', 'approval_policy="never"',
        ...this.#winSandboxConfigArgs(),
        '-c', `default_permissions=${JSON.stringify(profileName)}`,
        '-c', `permissions.${profileName}.filesystem=${fsToml}`,
        '--skip-git-repo-check',
        '-C', realWorkspaceCwd,
      ];
    }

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

    const resolved = resolveSpawnCommand(probe.bin, args, { platform: this.#platform });

    return {
      cmd: resolved.cmd,
      args: resolved.args,
      cwd: realWorkspaceCwd,
      stdinPrompt: fullStdin,
      extraEnv: {
        GIT_CONFIG_GLOBAL: isWin ? 'NUL' : '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      pathPrepend: this.#platform === 'darwin' ? ['/Library/Developer/CommandLineTools/usr/bin'] : [],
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
