/** Sorts a failed CI run: a broken runner, a branch that was already red, or this change's own fault. */
import { run } from './worktree-diff.ts';

/** Failing commits in a row (the first one and three fixes) after which a fix no longer starts by itself. */
export const MAX_CI_FIX_ROUNDS = 3;

const INFRA_RE = /runner has received a shutdown signal|lost communication with the server|No space left on device|Could not resolve host|\b(?:ECONNRESET|EAI_AGAIN|ETIMEDOUT)\b|TLS handshake timeout|toomanyrequests|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)/i;

export interface CiRun {
  repo: string;
  runId: number;
  attempt: number;
  conclusion: string;
  workflowId: number;
  baseBranch: string;
}

export interface CiClient {
  /** Result of the workflow's latest finished run on a branch; null when unknown. */
  latestConclusion: (ci: CiRun, cwd: string) => Promise<string | null>;
  /** True when GitHub accepted the rerun. */
  rerunFailed: (ci: CiRun, cwd: string) => Promise<boolean>;
}

export const ghCiClient: CiClient = {
  async latestConclusion(ci, cwd) {
    const res = await run('gh', [
      'run', 'list', '--repo', ci.repo, '--branch', ci.baseBranch, '--workflow', String(ci.workflowId),
      '--status', 'completed', '--limit', '5', '--json', 'conclusion',
    ], cwd);
    if (res.code !== 0) return null;
    const runs = JSON.parse(res.stdout) as Array<{ conclusion?: string }>;
    // Cancelled and skipped runs tell nothing.
    return runs.map((r) => r.conclusion ?? '').find((c) => c === 'success' || FAILED_CI.has(c)) ?? null;
  },
  async rerunFailed(ci, cwd) {
    return (await run('gh', ['run', 'rerun', String(ci.runId), '--repo', ci.repo, '--failed'], cwd)).code === 0;
  },
};

export const FAILED_CI = new Set(['failure', 'timed_out', 'startup_failure']);

export const looksLikeInfra = (ci: CiRun, log: string): boolean =>
  ci.conclusion === 'startup_failure' || INFRA_RE.test(log);

export type CiVerdict = 'rerun' | 'base-red' | 'own';

export async function triageCi(client: CiClient, ci: CiRun, log: string, cwd: string): Promise<CiVerdict> {
  // One rerun only: a second identical failure is not bad luck.
  if (ci.attempt === 1 && looksLikeInfra(ci, log) && await client.rerunFailed(ci, cwd).catch(() => false)) return 'rerun';
  const base = await client.latestConclusion(ci, cwd).catch(() => null);
  return base !== null && FAILED_CI.has(base) ? 'base-red' : 'own';
}
