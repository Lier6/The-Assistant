import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './redact.ts';

export type WorkdirErrorCode =
  | 'MISSING_WORKDIR_CONFIG'
  | 'INVALID_WORKDIR_CONFIG'
  | 'WORKDIR_NOT_FOUND'
  | 'WORKDIR_NOT_DIRECTORY'
  | 'WORKDIR_OUTSIDE_ALLOWLIST'
  | 'WORKDIR_TRAVERSAL_BLOCKED';

export class WorkdirError extends Error {
  readonly code: WorkdirErrorCode;

  constructor(code: WorkdirErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = 'WorkdirError';
    this.code = code;
  }
}

export type ExecutionConfigErrorCode =
  | 'MISSING_ENV'
  | 'INVALID_ENV'
  | 'INVALID_AGY_CLI_BIN'
  | 'INVALID_CLAUDE_CLI_BIN'
  | 'INVALID_CODEX_CLI_BIN';

export class ExecutionConfigError extends Error {
  readonly code: ExecutionConfigErrorCode;

  constructor(code: ExecutionConfigErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = 'ExecutionConfigError';
    this.code = code;
  }
}

export interface WorkdirPolicy {
  defaultWorkdir: string | null;
  allowedWorkdirs: string[];
  allowedRoots: string[];
}

const PLACEHOLDER_RE = /^(REPLACE_WITH|YOUR_|<[^>]+>|changeme)/i;
const SHELL_META_RE = /[;&|`$<>!()'"\r\n]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;

function hasTraversalSegment(rawPath: string): boolean {
  const segments = rawPath.split(/[/\\]+/);
  return segments.some((seg) => seg === '..');
}

function validateConfiguredRoot(raw: string, envName: string): string {
  if (raw.includes('\0')) {
    throw new WorkdirError('INVALID_WORKDIR_CONFIG', `${envName} must not contain NUL bytes.`);
  }
  if (PLACEHOLDER_RE.test(raw)) {
    throw new WorkdirError('INVALID_WORKDIR_CONFIG', `${envName} contains a placeholder value.`);
  }
  if (hasTraversalSegment(raw)) {
    throw new WorkdirError(
      'INVALID_WORKDIR_CONFIG',
      `${envName} must not contain parent traversal ("..") segments.`,
    );
  }
  return raw;
}

export function loadWorkdirPolicy(
  env: Record<string, string | undefined>,
  options: { requireDefaultWorkdir?: boolean } = {},
): WorkdirPolicy {
  const rawDefault = env.THE_ASSISTANT_WORKDIR?.trim() ?? '';
  const defaultWorkdir = rawDefault
    ? validateConfiguredRoot(rawDefault, 'THE_ASSISTANT_WORKDIR')
    : null;

  if (options.requireDefaultWorkdir && !defaultWorkdir) {
    throw new WorkdirError(
      'MISSING_WORKDIR_CONFIG',
      'Missing required env: THE_ASSISTANT_WORKDIR',
    );
  }

  const rawAllowlist = env.THE_ASSISTANT_ALLOWED_WORKDIRS?.trim() ?? '';
  const allowedWorkdirs: string[] = [];
  if (rawAllowlist) {
    for (const part of rawAllowlist.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      allowedWorkdirs.push(validateConfiguredRoot(trimmed, 'THE_ASSISTANT_ALLOWED_WORKDIRS'));
    }
  }

  const deduped = new Set<string>();
  const allowedRoots: string[] = [];
  for (const entry of [...(defaultWorkdir ? [defaultWorkdir] : []), ...allowedWorkdirs]) {
    const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (!deduped.has(key)) {
      deduped.add(key);
      allowedRoots.push(entry);
    }
  }

  return {
    defaultWorkdir,
    allowedWorkdirs,
    allowedRoots,
  };
}

function resolveRealDirectory(rawPath: string, role: 'root' | 'candidate'): string {
  const resolved = path.resolve(rawPath);
  let realPath: string;
  try {
    realPath = fs.realpathSync(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WorkdirError(
        'WORKDIR_NOT_FOUND',
        role === 'root'
          ? `Configured workdir does not exist: ${rawPath}`
          : `Requested workdir does not exist: ${rawPath}`,
      );
    }
    throw new WorkdirError(
      role === 'root' ? 'INVALID_WORKDIR_CONFIG' : 'WORKDIR_NOT_FOUND',
      `Failed to resolve ${role} workdir "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch (err) {
    throw new WorkdirError(
      'WORKDIR_NOT_FOUND',
      `Failed to stat ${role} workdir "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new WorkdirError(
      'WORKDIR_NOT_DIRECTORY',
      `Workdir is not a directory: ${rawPath}`,
    );
  }
  return realPath;
}

export function isPathInsideRoot(targetRealPath: string, rootRealPath: string): boolean {
  const normTarget = process.platform === 'win32'
    ? path.resolve(targetRealPath).toLowerCase()
    : path.resolve(targetRealPath);
  const normRoot = process.platform === 'win32'
    ? path.resolve(rootRealPath).toLowerCase()
    : path.resolve(rootRealPath);

  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Resolves a requested workdir against configured allowlisted roots.
 * Fails closed on missing config, traversal segments (".."), NUL bytes,
 * non-existent/non-directory paths, and symlinks/junctions escaping the allowlist.
 * Returns the real filesystem path (unredacted so worker cwd stays usable).
 */
export function resolveContainedWorkdir(
  requestedWorkdir: string | undefined,
  policy: WorkdirPolicy,
): string {
  if (!policy.defaultWorkdir) {
    throw new WorkdirError(
      'MISSING_WORKDIR_CONFIG',
      'Missing required env: THE_ASSISTANT_WORKDIR',
    );
  }

  const trimmedReq = requestedWorkdir?.trim() ?? '';
  if (trimmedReq) {
    if (trimmedReq.includes('\0')) {
      throw new WorkdirError(
        'WORKDIR_TRAVERSAL_BLOCKED',
        'Requested workdir must not contain NUL bytes.',
      );
    }
    if (hasTraversalSegment(trimmedReq)) {
      throw new WorkdirError(
        'WORKDIR_TRAVERSAL_BLOCKED',
        'Requested workdir must not contain parent traversal ("..") segments.',
      );
    }
  }

  const defaultWorkdirReal = resolveRealDirectory(policy.defaultWorkdir, 'root');
  const realRoots: string[] = [defaultWorkdirReal];
  for (const root of policy.allowedRoots) {
    if (root === policy.defaultWorkdir) continue;
    realRoots.push(resolveRealDirectory(root, 'root'));
  }

  const candidatePath = !trimmedReq
    ? defaultWorkdirReal
    : path.isAbsolute(trimmedReq)
      ? path.resolve(trimmedReq)
      : path.resolve(defaultWorkdirReal, trimmedReq);

  const realCandidate = resolveRealDirectory(candidatePath, 'candidate');
  const allowed = realRoots.some((rootReal) => isPathInsideRoot(realCandidate, rootReal));
  if (!allowed) {
    throw new WorkdirError(
      'WORKDIR_OUTSIDE_ALLOWLIST',
      `Requested workdir is outside allowed roots: ${trimmedReq || realCandidate}`,
    );
  }

  return realCandidate;
}

function isRunnableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function existsInPath(binName: string, env: Record<string, string | undefined>): boolean {
  const rawPath = env.PATH ?? env.Path ?? '';
  if (!rawPath) return false;
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext ? `${binName}${ext}` : binName);
      if (isRunnableFile(candidate)) {
        return true;
      }
    }
  }
  return false;
}

export interface ValidateWorkerCliBinOptions {
  envName: string;
  errorCode: ExecutionConfigErrorCode;
  required?: boolean;
  checkExists?: boolean;
  env?: Record<string, string | undefined>;
}

export function validateWorkerCliBin(
  rawBin: string | undefined,
  options: ValidateWorkerCliBinOptions,
): string | null {
  const trimmed = rawBin?.trim() ?? '';
  if (!trimmed) {
    if (options.required) {
      throw new ExecutionConfigError('MISSING_ENV', `Missing required env: ${options.envName}`);
    }
    return null;
  }

  if (
    trimmed.includes('\0')
    || CONTROL_CHAR_RE.test(trimmed)
    || WHITESPACE_RE.test(trimmed)
    || SHELL_META_RE.test(trimmed)
    || PLACEHOLDER_RE.test(trimmed)
  ) {
    throw new ExecutionConfigError(
      options.errorCode,
      `${options.envName} contains invalid characters, whitespace, or a placeholder value.`,
    );
  }

  if (options.checkExists) {
    const hasPathSep = trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed);
    if (hasPathSep) {
      if (!isRunnableFile(trimmed)) {
        throw new ExecutionConfigError(
          options.errorCode,
          `${options.envName} does not point to an executable file: ${trimmed}`,
        );
      }
    } else if (!existsInPath(trimmed, options.env ?? process.env)) {
      throw new ExecutionConfigError(
        options.errorCode,
        `${options.envName} binary was not found in PATH: ${trimmed}`,
      );
    }
  }

  return trimmed;
}

export function validateAgyCliBin(
  rawBin: string | undefined,
  options: {
    required?: boolean;
    checkExists?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): string | null {
  return validateWorkerCliBin(rawBin, {
    envName: 'AGY_CLI_BIN',
    errorCode: 'INVALID_AGY_CLI_BIN',
    ...options,
  });
}

export function validateClaudeCliBin(
  rawBin: string | undefined,
  options: {
    required?: boolean;
    checkExists?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): string | null {
  return validateWorkerCliBin(rawBin, {
    envName: 'CLAUDE_CLI_BIN',
    errorCode: 'INVALID_CLAUDE_CLI_BIN',
    ...options,
  });
}

export function validateCodexCliBin(
  rawBin: string | undefined,
  options: {
    required?: boolean;
    checkExists?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): string | null {
  return validateWorkerCliBin(rawBin, {
    envName: 'CODEX_CLI_BIN',
    errorCode: 'INVALID_CODEX_CLI_BIN',
    ...options,
  });
}
