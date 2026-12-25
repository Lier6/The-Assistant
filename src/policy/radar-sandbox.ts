import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NativeCommandRunner, type CommandRunner } from '../adapters/types.ts';
import { redactSecrets } from './redact.ts';
import { isPathInsideRoot } from './workdir.ts';

export const DEFAULT_RADAR_SANDBOX_MAX_COUNT = 8;
export const DEFAULT_RADAR_SANDBOX_TTL_HOURS = 48;
export const DEFAULT_RADAR_CLONE_TIMEOUT_MS = 60_000;

const SANDBOX_META_FILENAME = '.radar-sandbox-meta.json';
const GITHUB_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})(?:\.git)?\/?$/;
const INVALID_SEGMENT_RE = /^\.{1,2}$/;

export type RadarSandboxErrorCode =
  | 'INVALID_REPO_URL'
  | 'SANDBOX_CONFIG_INVALID'
  | 'SANDBOX_CLONE_FAILED'
  | 'SANDBOX_SYMLINK_BLOCKED'
  | 'SANDBOX_OUTSIDE_ROOT';

export class RadarSandboxError extends Error {
  readonly code: RadarSandboxErrorCode;

  constructor(code: RadarSandboxErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = 'RadarSandboxError';
    this.code = code;
  }
}

export interface ValidatedGithubRadarRepo {
  owner: string;
  repo: string;
  normalizedUrl: string;
  slug: string;
}

export interface RadarSandboxMeta {
  slug: string;
  repoUrl: string;
  createdAtMs: number;
  lastAccessedAtMs: number;
}

export interface PreparedRadarSandbox {
  sandboxPath: string;
  repoUrl: string;
  slug: string;
  reused: boolean;
}

export interface RadarSandboxCleanupResult {
  removed: string[];
  remaining: number;
}

export interface RadarSandboxManagerOptions {
  sandboxRoot: string;
  maxSandboxes?: number;
  ttlHours?: number;
  cloneTimeoutMs?: number;
  gitBin?: string;
  runner?: CommandRunner;
  nowFn?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

export function validateGithubRadarRepoUrl(rawUrl: string): ValidatedGithubRadarRepo {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes('\0') || /\s/.test(trimmed) || trimmed.includes('@')) {
    throw new RadarSandboxError('INVALID_REPO_URL', `Rejected unsafe GitHub repository URL: "${trimmed}"`);
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new RadarSandboxError('INVALID_REPO_URL', `GitHub repository URL must not contain query/hash: "${trimmed}"`);
  }
  const match = GITHUB_URL_RE.exec(trimmed);
  if (!match) {
    throw new RadarSandboxError(
      'INVALID_REPO_URL',
      `Only HTTPS https://github.com/<owner>/<repo> URLs are allowed in Radar sandbox: "${trimmed}"`,
    );
  }
  const owner = match[1];
  const rawRepo = match[2];
  const repo = rawRepo.endsWith('.git') ? rawRepo.slice(0, -4) : rawRepo;
  if (
    !owner
    || !repo
    || INVALID_SEGMENT_RE.test(owner)
    || INVALID_SEGMENT_RE.test(repo)
    || owner.startsWith('-')
    || repo.startsWith('-')
    || owner.includes('..')
    || repo.includes('..')
  ) {
    throw new RadarSandboxError('INVALID_REPO_URL', `Rejected invalid GitHub owner/repo segments: "${owner}/${rawRepo}"`);
  }

  let slug = `${owner}__${repo}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
  if (!slug || slug.startsWith('.') || slug.startsWith('-')) {
    slug = `repo_${slug.replace(/^[.-]+/, '') || 'unknown'}`;
  }

  return {
    owner,
    repo,
    normalizedUrl: `https://github.com/${owner}/${repo}`,
    slug,
  };
}

export function assertNoSymlinksInside(dirPath: string): void {
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      throw new RadarSandboxError(
        'SANDBOX_CLONE_FAILED',
        `Failed to inspect cloned sandbox directory "${current}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new RadarSandboxError(
          'SANDBOX_SYMLINK_BLOCKED',
          `Blocked symbolic link inside untrusted Radar sandbox: ${entry.name}`,
        );
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

export function buildHardenedGitCloneArgs(
  repoUrl: string,
  targetDir: string,
  opts?: { useBlobFilter?: boolean },
): string[] {
  return [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.symlinks=false',
    '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false',
    '-c', 'filter.lfs.smudge=',
    '-c', 'filter.lfs.process=',
    '-c', 'filter.lfs.required=false',
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    'clone',
    '--depth=1',
    '--single-branch',
    '--no-tags',
    '--no-recurse-submodules',
    ...(opts?.useBlobFilter !== false ? ['--filter=blob:limit=1m'] : []),
    '--',
    repoUrl,
    targetDir,
  ];
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.TZ) env.TZ = process.env.TZ;
  return env;
}

function isManagedSandboxDirName(name: string): boolean {
  return !name.includes('.tmp-') && !name.startsWith('.') && !INVALID_SEGMENT_RE.test(name);
}

export class RadarSandboxManager {
  private readonly sandboxRoot: string;
  private readonly maxSandboxes: number;
  private readonly ttlMs: number;
  private readonly cloneTimeoutMs: number;
  private readonly gitBin: string;
  private readonly runner: CommandRunner;
  private readonly nowFn: () => number;
  private readonly onLog: NonNullable<RadarSandboxManagerOptions['onLog']>;

  constructor(options: RadarSandboxManagerOptions) {
    const rawRoot = options.sandboxRoot?.trim() ?? '';
    if (!rawRoot || rawRoot.includes('\0') || rawRoot.split(/[/\\]+/).some((s) => s === '..')) {
      throw new RadarSandboxError(
        'SANDBOX_CONFIG_INVALID',
        `Invalid Radar sandboxRoot: "${rawRoot}"`,
      );
    }
    this.sandboxRoot = path.resolve(rawRoot);

    const maxSandboxes = options.maxSandboxes ?? DEFAULT_RADAR_SANDBOX_MAX_COUNT;
    if (!Number.isInteger(maxSandboxes) || maxSandboxes < 1 || maxSandboxes > 50) {
      throw new RadarSandboxError(
        'SANDBOX_CONFIG_INVALID',
        `maxSandboxes must be an integer between 1 and 50, got ${String(maxSandboxes)}`,
      );
    }
    this.maxSandboxes = maxSandboxes;

    const ttlHours = options.ttlHours ?? DEFAULT_RADAR_SANDBOX_TTL_HOURS;
    if (!Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > 720) {
      throw new RadarSandboxError(
        'SANDBOX_CONFIG_INVALID',
        `ttlHours must be between 1 and 720, got ${String(ttlHours)}`,
      );
    }
    this.ttlMs = Math.floor(ttlHours * 3_600_000);

    const cloneTimeoutMs = options.cloneTimeoutMs ?? DEFAULT_RADAR_CLONE_TIMEOUT_MS;
    if (!Number.isFinite(cloneTimeoutMs) || cloneTimeoutMs < 1_000 || cloneTimeoutMs > 300_000) {
      throw new RadarSandboxError(
        'SANDBOX_CONFIG_INVALID',
        `cloneTimeoutMs must be between 1000 and 300000, got ${String(cloneTimeoutMs)}`,
      );
    }
    this.cloneTimeoutMs = Math.floor(cloneTimeoutMs);
    this.gitBin = options.gitBin?.trim() || 'git';
    this.runner = options.runner ?? new NativeCommandRunner();
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
  }

  getSandboxRoot(): string {
    return this.sandboxRoot;
  }

  private ensureRootDir(): string {
    fs.mkdirSync(this.sandboxRoot, { recursive: true, mode: 0o750 });
    return fs.realpathSync(this.sandboxRoot);
  }

  resolveSandboxPath(candidateDir: string): string {
    const trimmed = candidateDir.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new RadarSandboxError('SANDBOX_OUTSIDE_ROOT', 'Sandbox path must be non-empty.');
    }
    const rootReal = this.ensureRootDir();
    let candidateReal: string;
    try {
      candidateReal = fs.realpathSync(path.resolve(trimmed));
    } catch {
      throw new RadarSandboxError('SANDBOX_OUTSIDE_ROOT', `Sandbox directory does not exist: ${trimmed}`);
    }
    if (!isPathInsideRoot(candidateReal, rootReal) || candidateReal === rootReal) {
      throw new RadarSandboxError(
        'SANDBOX_OUTSIDE_ROOT',
        `Sandbox path escapes configured sandboxRoot: ${trimmed}`,
      );
    }
    if (!fs.statSync(candidateReal).isDirectory()) {
      throw new RadarSandboxError('SANDBOX_OUTSIDE_ROOT', `Sandbox path is not a directory: ${trimmed}`);
    }
    return candidateReal;
  }

  private readMeta(dirPath: string): RadarSandboxMeta | null {
    const metaPath = path.join(dirPath, SANDBOX_META_FILENAME);
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<RadarSandboxMeta>;
      if (typeof parsed.lastAccessedAtMs === 'number' && Number.isFinite(parsed.lastAccessedAtMs)) {
        return {
          slug: typeof parsed.slug === 'string' ? parsed.slug : path.basename(dirPath),
          repoUrl: typeof parsed.repoUrl === 'string' ? parsed.repoUrl : '',
          createdAtMs: typeof parsed.createdAtMs === 'number' ? parsed.createdAtMs : parsed.lastAccessedAtMs,
          lastAccessedAtMs: parsed.lastAccessedAtMs,
        };
      }
    } catch {
      // Fallback to directory mtime.
    }
    try {
      const st = fs.statSync(dirPath);
      return {
        slug: path.basename(dirPath),
        repoUrl: '',
        createdAtMs: st.mtimeMs,
        lastAccessedAtMs: st.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  private writeMeta(dirPath: string, meta: RadarSandboxMeta): void {
    const metaPath = path.join(dirPath, SANDBOX_META_FILENAME);
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { encoding: 'utf8', mode: 0o640 });
  }

  private listManagedEntries(): Array<{ name: string; fullPath: string; lastAccessedAtMs: number }> {
    if (!fs.existsSync(this.sandboxRoot)) return [];
    const entries = fs.readdirSync(this.sandboxRoot, { withFileTypes: true });
    const out: Array<{ name: string; fullPath: string; lastAccessedAtMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !isManagedSandboxDirName(entry.name)) {
        continue;
      }
      const fullPath = path.join(this.sandboxRoot, entry.name);
      const meta = this.readMeta(fullPath);
      out.push({
        name: entry.name,
        fullPath,
        lastAccessedAtMs: meta?.lastAccessedAtMs ?? 0,
      });
    }
    out.sort((a, b) => a.lastAccessedAtMs - b.lastAccessedAtMs);
    return out;
  }

  cleanupSandboxes(opts?: { removeAll?: boolean }): RadarSandboxCleanupResult {
    if (!fs.existsSync(this.sandboxRoot)) {
      return { removed: [], remaining: 0 };
    }
    const rootReal = this.ensureRootDir();
    const removeAll = opts?.removeAll === true;
    const now = this.nowFn();
    const removed: string[] = [];

    const entries = fs.readdirSync(this.sandboxRoot, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(this.sandboxRoot, entry.name);
      if (entry.isSymbolicLink()) {
        fs.unlinkSync(fullPath);
        removed.push(entry.name);
        continue;
      }
      if (!entry.isDirectory()) continue;

      if (entry.name.includes('.tmp-')) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed.push(entry.name);
        continue;
      }
      if (!isManagedSandboxDirName(entry.name)) continue;

      const meta = this.readMeta(fullPath);
      const expired = !meta || (now - meta.lastAccessedAtMs) > this.ttlMs;
      if (removeAll || expired) {
        const realTarget = fs.realpathSync(fullPath);
        if (isPathInsideRoot(realTarget, rootReal) && realTarget !== rootReal) {
          fs.rmSync(realTarget, { recursive: true, force: true });
          removed.push(entry.name);
        }
      }
    }

    const remaining = this.listManagedEntries().length;
    if (removed.length > 0) {
      this.onLog('info', 'radar_sandbox_cleanup', `Cleaned ${removed.length} radar sandbox dir(s); remaining=${remaining}.`);
    }
    return { removed, remaining };
  }

  removeSandbox(slugOrPath: string): boolean {
    const trimmed = slugOrPath.trim();
    if (!trimmed || trimmed.includes('\0')) return false;
    if (!fs.existsSync(this.sandboxRoot)) return false;

    const candidate = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(this.sandboxRoot, trimmed);
    if (!fs.existsSync(candidate)) return false;

    const rootReal = this.ensureRootDir();
    let candidateReal: string;
    try {
      candidateReal = fs.realpathSync(candidate);
    } catch {
      return false;
    }
    if (!isPathInsideRoot(candidateReal, rootReal) || candidateReal === rootReal) {
      throw new RadarSandboxError(
        'SANDBOX_OUTSIDE_ROOT',
        `Refused to remove path outside radar sandboxRoot: ${slugOrPath}`,
      );
    }
    fs.rmSync(candidateReal, { recursive: true, force: true });
    this.onLog('info', 'radar_sandbox_removed', `Removed radar sandbox ${path.basename(candidateReal)}.`);
    return true;
  }

  async prepareSandbox(input: {
    repoFullName: string;
    htmlUrl?: string;
    signal?: AbortSignal;
  }): Promise<PreparedRadarSandbox> {
    const rawUrl = input.htmlUrl?.trim() || `https://github.com/${input.repoFullName.trim()}`;
    const validated = validateGithubRadarRepoUrl(rawUrl);
    const rootReal = this.ensureRootDir();

    this.cleanupSandboxes({ removeAll: false });

    const targetDir = path.join(rootReal, validated.slug);
    const now = this.nowFn();

    if (fs.existsSync(targetDir)) {
      try {
        const realExisting = this.resolveSandboxPath(targetDir);
        assertNoSymlinksInside(realExisting);
        const existingMeta = this.readMeta(realExisting);
        this.writeMeta(realExisting, {
          slug: validated.slug,
          repoUrl: validated.normalizedUrl,
          createdAtMs: existingMeta?.createdAtMs ?? now,
          lastAccessedAtMs: now,
        });
        return {
          sandboxPath: realExisting,
          repoUrl: validated.normalizedUrl,
          slug: validated.slug,
          reused: true,
        };
      } catch (err) {
        if (err instanceof RadarSandboxError && err.code === 'SANDBOX_SYMLINK_BLOCKED') {
          fs.rmSync(targetDir, { recursive: true, force: true });
          throw err;
        }
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }

    const tmpDir = path.join(rootReal, `${validated.slug}.tmp-${crypto.randomUUID().slice(0, 8)}`);
    const env = buildSanitizedGitEnv();

    try {
      let cloneRes = await this.runner.run(
        this.gitBin,
        buildHardenedGitCloneArgs(validated.normalizedUrl, tmpDir, { useBlobFilter: true }),
        { cwd: rootReal, env, timeoutMs: this.cloneTimeoutMs, signal: input.signal },
      );

      if (cloneRes.exitCode !== 0 && /--filter|blob:limit|partial clone/i.test(cloneRes.stderr)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        cloneRes = await this.runner.run(
          this.gitBin,
          buildHardenedGitCloneArgs(validated.normalizedUrl, tmpDir, { useBlobFilter: false }),
          { cwd: rootReal, env, timeoutMs: this.cloneTimeoutMs, signal: input.signal },
        );
      }

      if (cloneRes.exitCode !== 0) {
        const errText = redactSecrets((cloneRes.stderr || cloneRes.stdout || 'git clone failed').slice(0, 300));
        throw new RadarSandboxError(
          'SANDBOX_CLONE_FAILED',
          `Hardened git clone failed for ${validated.normalizedUrl} (exit=${cloneRes.exitCode}): ${errText}`,
        );
      }

      if (!fs.existsSync(tmpDir)) {
        throw new RadarSandboxError(
          'SANDBOX_CLONE_FAILED',
          `git clone succeeded but target directory missing: ${tmpDir}`,
        );
      }

      assertNoSymlinksInside(tmpDir);

      // Enforce LRU cap only after clone + symlink check succeed so failing/malicious clones never evict healthy sandboxes.
      const live = this.listManagedEntries();
      const evictCount = Math.max(0, live.length - (this.maxSandboxes - 1));
      for (let i = 0; i < evictCount; i++) {
        const oldest = live[i];
        try {
          fs.rmSync(oldest.fullPath, { recursive: true, force: true });
          this.onLog('info', 'radar_sandbox_evicted', `Evicted oldest radar sandbox ${oldest.name} (LRU cap=${this.maxSandboxes}).`);
        } catch {
          // Non-fatal eviction error.
        }
      }

      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      fs.renameSync(tmpDir, targetDir);

      const finalReal = this.resolveSandboxPath(targetDir);
      this.writeMeta(finalReal, {
        slug: validated.slug,
        repoUrl: validated.normalizedUrl,
        createdAtMs: now,
        lastAccessedAtMs: now,
      });
      this.onLog('info', 'radar_sandbox_cloned', `Cloned ${validated.normalizedUrl} into read-only sandbox ${validated.slug}.`);
      return {
        sandboxPath: finalReal,
        repoUrl: validated.normalizedUrl,
        slug: validated.slug,
        reused: false,
      };
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (err instanceof RadarSandboxError) throw err;
      throw new RadarSandboxError(
        'SANDBOX_CLONE_FAILED',
        `Radar sandbox clone error for ${validated.normalizedUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
