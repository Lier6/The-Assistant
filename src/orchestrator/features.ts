/** Opt-in parallelism, safety, review and ecosystem settings, parsed once from the environment. */
import fs from 'node:fs';
import path from 'node:path';
import { loadGenericCliSpecs, type GenericCliSpec } from '../adapters/generic-cli-adapter.ts';
import { parseDriveRemote } from '../discord/drive-upload.ts';
import { DEFAULT_VIDEO_TOOLS_DIR, findVideoTools, type VideoTools } from '../media/video.ts';
import { parsePreExecTargets, type PreExecTarget } from '../policy/preexec-gate.ts';
import { vscodeUri } from '../review/editor-link.ts';

export interface FeatureConfig {
  maxConcurrentTasks: number;
  preExecTargets: PreExecTarget[];
  /** `'auto'` (unset): isolate turbo tasks whenever a worktree root is available. */
  turboRequiresWorktree: boolean | 'auto';
  worktreeLinkPaths: string[];
  /** Ignored paths treated as disposable (in addition to `node_modules` and `worktreeLinkPaths`). Never `.env*`. */
  worktreeDisposableIgnored: string[];
  autoReview: boolean;
  /** `local` or an SSH host; adds "Open in VS Code" links. */
  vscodeHost?: string;
  /** `publishCheckMs`: time for the repository's own tests before Merge or PR (0 = do not run them). */
  review?: { host: string; port: number; baseUrl?: string; allowPublish: boolean; publishCheckMs: number };
  /** Snapshots a folder before a task edits it in place, so the turn can be undone. */
  checkpoints: boolean;
  /** `followup`: failed CI and PR comments come back to the thread as an edit task. */
  github?: { secret: string; repos: Map<string, string>; label: string; followup: boolean };
  /** Run review page and GitHub feedback at once instead of asking in the thread first. */
  feedbackAutorun: boolean;
  cliSpecs: GenericCliSpec[];
  memoryMaintenanceHours: number;
  /** New project notes that trigger a tidy by a worker (0 = off). */
  memoryTidyNotes: number;
  /** Longest wait for a quota reset before a task fails instead of resuming by itself (0 = off). */
  quotaResumeMaxHours: number;
  /** Claude does not start with this much or less of its 5h window left. */
  claudeMinRemainingPercent: number;
  /** rclone `remote:folder` for files Discord cannot take; unset = off. */
  driveRemote?: string;
  /** ffmpeg and friends for reading videos; unset when they are not installed. */
  videoTools?: VideoTools;
  /** Where read videos are kept; unset = next to the bot's database. */
  videoLibraryDir?: string;
  /** Optional absolute path to a Netscape cookies.txt file for login-required Facebook videos. */
  facebookCookiesPath?: string;
}

type Env = Record<string, string | undefined>;

function intEnv(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const boolEnv = (env: Env, key: string) => ['true', '1', 'yes', 'on'].includes(env[key]?.trim().toLowerCase() ?? '');

function turboWorktreeEnv(env: Env): boolean | 'auto' {
  const raw = env.THE_ASSISTANT_TURBO_REQUIRE_WORKTREE?.trim().toLowerCase();
  if (!raw) return 'auto';
  if (['true', '1', 'yes', 'on'].includes(raw)) return true;
  if (['false', '0', 'no', 'off'].includes(raw)) return false;
  throw new Error('THE_ASSISTANT_TURBO_REQUIRE_WORKTREE must be true or false.');
}

export function loadFeatureConfig(env: Env): FeatureConfig {
  const port = intEnv(env, 'THE_ASSISTANT_REVIEW_PORT', 0, 0, 65535);
  const secret = env.THE_ASSISTANT_GITHUB_SECRET?.trim();
  const repos = new Map(
    (env.THE_ASSISTANT_GITHUB_REPOS ?? '')
      .split(',')
      .map((pair) => pair.split('=').map((s) => s.trim()))
      .filter(([repo, project]) => repo && project)
      .map(([repo, project]) => [repo.toLowerCase(), project] as const),
  );
  if (secret && (!port || repos.size === 0)) {
    throw new Error('GitHub webhook needs THE_ASSISTANT_REVIEW_PORT and THE_ASSISTANT_GITHUB_REPOS.');
  }
  const vscodeHost = env.THE_ASSISTANT_VSCODE_SSH_HOST?.trim();
  vscodeUri('/', vscodeHost); // fail at startup on a malformed host
  const driveRemote = parseDriveRemote(env.THE_ASSISTANT_DRIVE_REMOTE);
  const videoTools = findVideoTools(env.THE_ASSISTANT_VIDEO_TOOLS_DIR?.trim() || DEFAULT_VIDEO_TOOLS_DIR);
  // Beside `.worktrees`, so that videos land on the workspace disk and the AI CLIs may read them.
  const worktrees = defaultWorktreeRoot(env.THE_ASSISTANT_WORKDIR);
  const videoLibraryDir = env.THE_ASSISTANT_VIDEO_LIBRARY_DIR?.trim()
    || (worktrees ? path.join(path.dirname(worktrees), '.videos') : undefined);
  if (videoLibraryDir && !path.isAbsolute(videoLibraryDir)) {
    throw new Error('THE_ASSISTANT_VIDEO_LIBRARY_DIR must be an absolute path.');
  }
  const facebookCookiesPath = env.THE_ASSISTANT_FACEBOOK_COOKIES?.trim() || undefined;
  if (facebookCookiesPath && !path.isAbsolute(facebookCookiesPath)) {
    throw new Error('THE_ASSISTANT_FACEBOOK_COOKIES must be an absolute path.');
  }
  const specFile = env.THE_ASSISTANT_CLI_ADAPTERS?.trim();
  return {
    maxConcurrentTasks: intEnv(env, 'THE_ASSISTANT_MAX_CONCURRENT_TASKS', 2, 1, 8),
    preExecTargets: parsePreExecTargets(env.THE_ASSISTANT_PREEXEC_GATE?.trim() || 'all'),
    turboRequiresWorktree: turboWorktreeEnv(env),
    worktreeLinkPaths: (env.THE_ASSISTANT_WORKTREE_LINK ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== '.git' && s !== '..' && !s.includes('/') && !s.includes('\\')),
    worktreeDisposableIgnored: (env.THE_ASSISTANT_WORKTREE_DISPOSABLE_IGNORED ?? '')
      .split(',')
      .map((s) => s.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      .filter((s) => {
        if (!s || s === '.git') return false;
        const segments = s.split('/');
        return segments.every((seg) => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.env'));
      }),
    autoReview: boolEnv(env, 'THE_ASSISTANT_AUTO_REVIEW'),
    ...(vscodeHost ? { vscodeHost } : {}),
    ...(port
      ? {
          review: {
            host: env.THE_ASSISTANT_REVIEW_HOST?.trim() || '127.0.0.1',
            port,
            ...(env.THE_ASSISTANT_REVIEW_URL?.trim() ? { baseUrl: env.THE_ASSISTANT_REVIEW_URL.trim() } : {}),
            allowPublish: boolEnv(env, 'THE_ASSISTANT_REVIEW_ALLOW_PUBLISH'),
            publishCheckMs: intEnv(env, 'THE_ASSISTANT_PUBLISH_CHECK_MINUTES', 10, 0, 60) * 60_000,
            ...(vscodeHost ? { vscodeHost } : {}),
          },
        }
      : {}),
    ...(secret
      ? {
          github: {
            secret,
            repos,
            label: env.THE_ASSISTANT_GITHUB_LABEL?.trim() || 'assistant',
            followup: boolEnv(env, 'THE_ASSISTANT_GITHUB_FOLLOWUP'),
          },
        }
      : {}),
    feedbackAutorun: boolEnv(env, 'THE_ASSISTANT_FEEDBACK_AUTORUN'),
    checkpoints: !['false', '0', 'no', 'off'].includes(env.THE_ASSISTANT_CHECKPOINTS?.trim().toLowerCase() ?? ''),
    cliSpecs: specFile ? loadGenericCliSpecs(path.resolve(specFile)) : [],
    memoryTidyNotes: intEnv(env, 'THE_ASSISTANT_MEMORY_TIDY_NOTES', 15, 0, 500),
    memoryMaintenanceHours: intEnv(env, 'THE_ASSISTANT_MEMORY_MAINTENANCE_HOURS', 0, 0, 720),
    quotaResumeMaxHours: intEnv(env, 'THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS', 6, 0, 168),
    claudeMinRemainingPercent: intEnv(env, 'THE_ASSISTANT_CLAUDE_MIN_REMAINING_PERCENT', 10, 0, 90),
    ...(driveRemote ? { driveRemote } : {}),
    ...(videoTools ? { videoTools } : {}),
    ...(videoLibraryDir ? { videoLibraryDir } : {}),
    ...(facebookCookiesPath ? { facebookCookiesPath } : {}),
  };
}

/** `<workdir>/.worktrees`, only when the workdir is not itself inside a git checkout. */
export function defaultWorktreeRoot(workdir: string | undefined): string | undefined {
  const base = workdir?.trim();
  if (!base || !path.isAbsolute(base) || !fs.existsSync(base)) return undefined;
  for (let dir = path.resolve(base); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return undefined;
    if (dir === path.dirname(dir)) break;
  }
  return path.join(base, '.worktrees');
}
