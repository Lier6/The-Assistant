/** Agent-driven task decomposition: split a big goal into 2-6 parallel worktree subtasks. */
import { redactSecrets } from '../policy/redact.ts';

export interface DecomposedSubtask {
  title: string;
  prompt: string;
  tier: 'low' | 'medium' | 'high';
  files: string[];
}

export interface DecomposePlanRecord {
  id: string;
  goal: string;
  workdir: string;
  mode: 'accept-edits' | 'turbo';
  projectId: string | null;
  threadId: string | null;
  channelId: string;
  requestedBy: string;
  status: 'pending' | 'running' | 'cancelled';
  subtasks: DecomposedSubtask[];
  queuedTaskIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export const DECOMPOSE_PROMPT_PREFIX = '[WORKFLOW: DECOMPOSE]';
export const GRILL_PROMPT_PREFIX = '[WORKFLOW: GRILL-ME]';

export function buildDecomposePrompt(goal: string): string {
  return [
    DECOMPOSE_PROMPT_PREFIX,
    'Read-only: inspect the codebase (DO NOT edit files). Split the goal below into 2 to 6 INDEPENDENT subtasks with non-overlapping files/modules so each runs in its own git worktree and merges cleanly.',
    'In the "reply" field, provide:',
    '1. A concise overview of the split plan (what each subtask does and which files it touches).',
    '2. At the end of "reply", include exactly one ```json block matching:',
    '```json',
    '{"subtasks":[{"title":"Short name","prompt":"Detailed instructions + verification","tier":"low|medium|high","files":["path/to/file.ts"]}]}',
    '```',
    '',
    'Mục tiêu:',
    goal,
  ].join('\n');
}

export function extractDecomposeGoal(prompt: string): string {
  const marker = '\nMục tiêu:\n';
  const idx = prompt.indexOf(marker);
  if (idx >= 0) return prompt.slice(idx + marker.length).trim();
  return prompt.replace(DECOMPOSE_PROMPT_PREFIX, '').trim();
}

function normalizeTier(raw: unknown): 'low' | 'medium' | 'high' {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'low' || value === 'fast') return 'low';
  if (value === 'high') return 'high';
  return 'medium';
}

function findCandidateJsonStrings(rawText: string): string[] {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(rawText)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }

  // Fallback: balanced top-level JSON objects containing "subtasks".
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const slice = rawText.slice(start, i + 1);
        if (slice.includes('"subtasks"')) candidates.push(slice);
        start = -1;
      } else if (depth < 0) {
        depth = 0;
      }
    }
  }
  return candidates;
}

/**
 * Extracts and validates 2-6 independent subtasks from a decompose planner reply.
 * Returns `[]` if fewer than 2 valid subtasks are found.
 */
export function parseDecomposeSubtasks(rawText: string): DecomposedSubtask[] {
  if (!rawText || !rawText.trim()) return [];
  const candidates = findCandidateJsonStrings(rawText);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidates[i]!);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const rawList = (parsed as { subtasks?: unknown }).subtasks;
    if (!Array.isArray(rawList)) continue;
    const out: DecomposedSubtask[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? redactSecrets(rec.title).trim().slice(0, 120) : '';
      const prompt = typeof rec.prompt === 'string' ? redactSecrets(rec.prompt).trim().slice(0, 2000) : '';
      if (!title || !prompt) continue;
      const files = Array.isArray(rec.files)
        ? rec.files
            .filter((f): f is string => typeof f === 'string')
            .map((f) => redactSecrets(f).trim().slice(0, 200))
            .filter(Boolean)
            .slice(0, 10)
        : [];
      out.push({
        title,
        prompt,
        tier: normalizeTier(rec.tier),
        files,
      });
      if (out.length >= 6) break;
    }
    if (out.length >= 2) return out;
  }
  return [];
}
