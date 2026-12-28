/** Decides whether a task that found every model out of quota may wait for the reset and run again. */
import type { ProjectHarness } from '../store/sqlite-store.ts';

export const MAX_QUOTA_RESUMES = 3;
/** Providers sometimes reopen slightly after the time they announce. */
const RESET_GRACE_MS = 30_000;

const HARNESS_COOLDOWN_PROVIDERS: Partial<Record<ProjectHarness, string>> = {
  claude: 'claude-cli',
  codex: 'codex-cli',
};

export interface QuotaResumeInput {
  /** 0 turns the feature off. */
  maxWaitMs: number;
  nowMs: number;
  previousResumes: number;
  harness: ProjectHarness;
  /** A step already ran with edit rights, so a rerun could repeat its side effects. */
  editsMayHaveRun: boolean;
  cooldowns: ReadonlyArray<{ provider: string; cooldownUntilMs: number }>;
}

/** Time to run again, or null when the task should fail as usual. */
export function planQuotaResume(input: QuotaResumeInput): number | null {
  if (input.maxWaitMs <= 0 || input.editsMayHaveRun || input.previousResumes >= MAX_QUOTA_RESUMES) return null;
  // A pinned Claude/Codex task gains nothing from another CLI's earlier reset.
  const provider = HARNESS_COOLDOWN_PROVIDERS[input.harness];
  const resets = input.cooldowns
    .filter((c) => c.cooldownUntilMs > input.nowMs && (!provider || c.provider === provider))
    .map((c) => c.cooldownUntilMs);
  if (resets.length === 0) return null;
  const resumeAtMs = Math.min(...resets) + RESET_GRACE_MS;
  return resumeAtMs - input.nowMs <= input.maxWaitMs + RESET_GRACE_MS ? resumeAtMs : null;
}
