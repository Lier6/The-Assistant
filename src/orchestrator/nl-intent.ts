import type {
  ProjectDefaultMode,
  ProjectDefaultTier,
  ProjectHarness,
  ProjectSplitStrategy,
} from '../store/sqlite-store.ts';
import type { SlashCommandName } from '../discord/commands.ts';

export type NaturalWorkflow = 'plan' | 'grill' | 'goal' | 'decompose';

export interface ParseNaturalIntentOptions {
  isInThread?: boolean;
  hasAttachments?: boolean;
}

export interface NaturalTaskOverrides {
  harness?: ProjectHarness;
  preferredModel?: string | null;
  requestedTier?: ProjectDefaultTier;
  mode?: ProjectDefaultMode;
  workflow?: NaturalWorkflow;
  isolationMode?: 'none' | 'worktree';
  splitStrategy?: ProjectSplitStrategy;
  labels: string[];
  rejectedNotes: string[];
}

export interface NaturalSlashDispatch {
  commandName: SlashCommandName;
  subcommand?: string;
  options: Record<string, string>;
}

export interface NaturalSettingUpdate {
  resetAuto?: boolean;
  defaultHarness?: ProjectHarness;
  preferredModel?: string | null;
  defaultTier?: ProjectDefaultTier;
  splitStrategy?: ProjectSplitStrategy;
  description: string;
  rejectedReason?: string;
}

export interface ParsedNaturalIntent {
  kind: 'task' | 'slash' | 'setting';
  slashCommand?: NaturalSlashDispatch;
  settingUpdate?: NaturalSettingUpdate;
  taskOverrides?: NaturalTaskOverrides;
  cleanedPrompt: string;
  emptyPromptHint?: string;
}

export function stripViDiacritics(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (m) => (m === 'đ' ? 'd' : 'D'));
}

function normalizeText(text: string): string {
  return stripViDiacritics(text).toLowerCase().replace(/\s+/g, ' ').trim();
}

function stripOuterPunctuation(text: string): string {
  return text.replace(/^[\s.,;:!?()[\]"'—–-]+|[\s.,;:!?()[\]"'—–-]+$/g, '').trim();
}

function stripPoliteTail(norm: string): string {
  let out = stripOuterPunctuation(norm);
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out
      .replace(
        /\s+(?:di|nhe|nha|giup|giup minh|dum|dum minh|voi|cho minh|cho toi|nao|ay|luon|ngay|nhe ban|nha ban)$/,
        '',
      )
      .trim();
    out = stripOuterPunctuation(out);
  }
  return out;
}

const QUESTION_LEAD_RE =
  /^(?:tai sao|vi sao|sao\s|why\s|how\s|what\s|so sanh|giai thich tai sao|check tai sao|kiem tra tai sao)/;

const EXPLICIT_SCOPE_RE =
  /\b(?:cho\s+(?:prompt|promt|cau|luot|tin|task|yeu cau)\s+nay|luot\s+nay|for\s+this\s+(?:prompt|turn|message|task)|this\s+turn)\b/;

const PERSISTENT_SCOPE_EXCLUDE_RE =
  /\b(?:cho\s+(?:prompt|promt|cau|luot|tin|task|yeu cau)\s+nay|luot\s+nay|for\s+this\s+(?:prompt|turn|message|task)|this\s+turn)\b/;

const HAIKU_DIRECT_REJECT_MSG =
  'Haiku chỉ chạy việc Opus giao — tự chuyển sang Claude Sonnet (bậc thấp nhất cho chat trực tiếp).';
const HAIKU_PIN_REJECT_MSG =
  'Haiku chỉ chạy việc Opus giao, không ghim làm model chat trực tiếp.';

interface ModelSpec {
  harness: ProjectHarness;
  preferredModel: string | null;
  defaultTier?: ProjectDefaultTier;
  splitStrategy?: ProjectSplitStrategy;
  label: string;
  rejectedNote?: string;
}

const MODEL_PATTERNS: ReadonlyArray<{ re: RegExp; spec: ModelSpec }> = [
  {
    re: /^(?:orchestrator\s*\(?\s*neon\s*\)?|orch\s+neon)$/,
    spec: {
      harness: 'agy',
      preferredModel: 'Orchestrator (Neon)',
      defaultTier: 'medium',
      splitStrategy: 'single',
      label: 'Orchestrator (Neon)',
    },
  },
  {
    re: /^(?:orchestrator\s*\(?\s*carbon\s*\)?|orch\s+carbon)$/,
    spec: {
      harness: 'agy',
      preferredModel: 'Orchestrator (Carbon)',
      defaultTier: 'high',
      splitStrategy: 'single',
      label: 'Orchestrator (Carbon)',
    },
  },
  {
    re: /^(?:claude\s+)?opus$/,
    spec: {
      harness: 'claude',
      preferredModel: 'opus',
      defaultTier: 'high',
      label: 'claude • opus',
    },
  },
  {
    re: /^(?:claude\s+)?sonnet$/,
    spec: {
      harness: 'claude',
      preferredModel: 'sonnet',
      defaultTier: 'medium',
      label: 'claude • sonnet',
    },
  },
  {
    re: /^(?:claude\s+)?haiku$/,
    spec: {
      harness: 'claude',
      preferredModel: null,
      defaultTier: 'low',
      label: 'claude • sonnet (low)',
      rejectedNote: HAIKU_DIRECT_REJECT_MSG,
    },
  },
  {
    re: /^(?:gemini(?:\s+4)?\s+)?neon\s+high$/,
    spec: {
      harness: 'agy',
      preferredModel: 'gemini-4-neon-high',
      defaultTier: 'high',
      label: 'gemini-4-neon-high',
    },
  },
  {
    re: /^(?:gemini(?:\s+4)?\s+)?neon(?:\s+medium)?$/,
    spec: {
      harness: 'agy',
      preferredModel: 'gemini-4-neon-medium',
      defaultTier: 'medium',
      label: 'gemini-4-neon-medium',
    },
  },
  {
    re: /^(?:gemini(?:\s+4)?\s+)?carbon\s+medium$/,
    spec: {
      harness: 'agy',
      preferredModel: 'gemini-4-carbon-medium',
      defaultTier: 'medium',
      label: 'gemini-4-carbon-medium',
    },
  },
  {
    re: /^(?:gemini(?:\s+4)?\s+)?carbon(?:\s+high)?$/,
    spec: {
      harness: 'agy',
      preferredModel: 'gemini-4-carbon-high',
      defaultTier: 'high',
      label: 'gemini-4-carbon-high',
    },
  },
  {
    re: /^(?:gemini\s+)?helium\s+low$/,
    spec: {
      harness: 'agy',
      preferredModel: 'gemini-helium-low',
      defaultTier: 'fast',
      label: 'gemini-helium-low',
    },
  },
  {
    re: /^(?:gemini\s+)?helium(?:\s+medium)?$/,
    spec: {
      harness: 'agy',
      preferredModel: 'gemini-helium-medium',
      defaultTier: 'low',
      label: 'gemini-helium-medium',
    },
  },
];

const HARNESS_PATTERNS: ReadonlyArray<{ re: RegExp; harness: ProjectHarness; label: string }> = [
  { re: /^claude(?:\s+code|\s+cli)?$/, harness: 'claude', label: 'claude (auto tier)' },
  { re: /^(?:agy|antigravity)(?:\s+cli)?$/, harness: 'agy', label: 'agy (auto tier)' },
  { re: /^codex(?:\s+cli)?$/, harness: 'codex', label: 'codex (auto tier)' },
];

function parseTierValue(raw: string): ProjectDefaultTier | undefined {
  const n = stripOuterPunctuation(normalizeText(raw));
  if (n === 'auto' || n === 'tu dong') return 'auto';
  if (n === 'fast' || n === 'nhanh') return 'fast';
  if (n === 'low' || n === 'nhe' || n === 'thap') return 'low';
  if (n === 'medium' || n === 'vua' || n === 'trung binh') return 'medium';
  if (n === 'high' || n === 'cao' || n === 'nang') return 'high';
  return undefined;
}

function parseSplitValue(raw: string): ProjectSplitStrategy | undefined {
  const n = stripOuterPunctuation(normalizeText(raw));
  if (n === 'auto' || n === 'tu dong') return 'auto';
  if (n === 'single' || n === '1 luot' || n === 'mot luot') return 'single';
  if (n === 'phased' || n === '2 pha' || n === 'chia 2 pha' || n === 'chia pha') return 'phased';
  return undefined;
}

function matchModelSpec(raw: string): ModelSpec | undefined {
  const n = stripOuterPunctuation(normalizeText(raw)).replace(/^(?:model\s+)/, '').trim();
  for (const entry of MODEL_PATTERNS) {
    if (entry.re.test(n)) return entry.spec;
  }
  return undefined;
}

function matchHarness(raw: string): { harness: ProjectHarness; label: string } | undefined {
  const n = stripOuterPunctuation(normalizeText(raw)).replace(/^(?:cli|harness)\s+/, '').trim();
  for (const entry of HARNESS_PATTERNS) {
    if (entry.re.test(n)) return { harness: entry.harness, label: entry.label };
  }
  return undefined;
}

function parseStandaloneSlash(raw: string): NaturalSlashDispatch | null {
  if (raw.includes('\n') || raw.length > 80) return null;
  const cleaned = stripPoliteTail(normalizeText(raw));
  if (!cleaned) return null;

  // Compact with optional focus
  const compactMatch = cleaned.match(
    /^(?:nen\s+(?:thread|ngu\s+canh)|compact(?:\s+thread)?)(?:\s+(?:tap\s+trung\s+vao|focus)\s+(.+))?$/,
  );
  if (compactMatch) {
    const focusRaw = compactMatch[1]?.trim();
    let originalFocus: string | undefined;
    if (focusRaw) {
      const m = raw.match(/(?:tập\s+trung\s+vào|tap\s+trung\s+vao|focus)\s+(.+)$/i);
      originalFocus = stripOuterPunctuation(m?.[1] ?? focusRaw);
    }
    return {
      commandName: 'compact',
      options: originalFocus ? { focus: originalFocus } : {},
    };
  }

  if (/^(?:luu\s+bai\s+hoc|rut\s+bai\s+hoc|learn(?:\s+phien\s+nay)?|hoc\s+tu\s+phien\s+nay)$/.test(cleaned)) {
    return { commandName: 'learn', options: {} };
  }
  if (/^(?:phien\s+moi|tao\s+phien\s+moi|reset\s+phien|lam\s+moi\s+phien|new\s+session)$/.test(cleaned)) {
    return { commandName: 'new', options: {} };
  }
  if (/^(?:dung\s+lai|dung\s+task|huy\s+task|stop(?:\s+task)?)$/.test(cleaned)) {
    return { commandName: 'stop', options: {} };
  }
  if (/^(?:xem\s+trang\s+thai|trang\s+thai(?:\s+bot)?|status|bot\s+status)$/.test(cleaned)) {
    return { commandName: 'status', options: {} };
  }
  if (/^(?:xem\s+quota|xem\s+usage|kiem\s+tra\s+quota|kiem\s+tra\s+han\s+muc|han\s+muc|usage|quota)$/.test(cleaned)) {
    return { commandName: 'usage', options: {} };
  }
  if (/^(?:mo\s+bang\s+model|bang\s+model|xem\s+model|cau\s+hinh\s+model|model\s+panel)$/.test(cleaned)) {
    return { commandName: 'model', options: {} };
  }
  if (/^(?:huong\s+dan|xem\s+lenh|help)$/.test(cleaned)) {
    return { commandName: 'help', options: {} };
  }

  return null;
}

function parseSettingUpdate(raw: string): NaturalSettingUpdate | null {
  if (raw.includes('\n') || raw.length > 140) return null;
  const norm = stripPoliteTail(normalizeText(raw));
  if (!norm || PERSISTENT_SCOPE_EXCLUDE_RE.test(norm)) return null;

  // Reset all to auto
  if (/^(?:quay\s+ve\s+auto|reset\s+ve\s+auto|reset\s+model|dua\s+ve\s+auto)$/.test(norm)) {
    return {
      resetAuto: true,
      description: 'Đã đưa toàn bộ cài đặt project về Tự động (`auto`).',
    };
  }

  // Clear pinned model
  if (/^(?:go\s+ghim|bo\s+ghim|clear\s+model|bo\s+ghim\s+model|go\s+ghim\s+model)$/.test(norm)) {
    return {
      preferredModel: null,
      description: 'Đã gỡ model ghim của project (quay về chọn model tự động).',
    };
  }

  // Change default tier
  const tierMatch = norm.match(
    /^(?:doi|dat|set|chuyen)\s+(?:bac|tier)(?:\s+mac\s+dinh)?\s+(?:sang|thanh|ve)\s+(.+)$/,
  );
  if (tierMatch) {
    const tier = parseTierValue(tierMatch[1]!);
    if (tier) {
      return {
        defaultTier: tier,
        description: `Đã đổi bậc tải mặc định của project → \`${tier}\`.`,
      };
    }
  }

  // Change default split strategy
  const splitMatch = norm.match(
    /^(?:doi|dat|set|chuyen)\s+(?:chia\s+pha|split)(?:\s+mac\s+dinh)?\s+(?:sang|thanh|ve)\s+(.+)$/,
  );
  if (splitMatch) {
    const split = parseSplitValue(splitMatch[1]!);
    if (split) {
      return {
        splitStrategy: split,
        description: `Đã đổi chiến lược chia pha mặc định của project → \`${split}\`.`,
      };
    }
  }

  // Change default harness / CLI
  const harnessMatch = norm.match(
    /^(?:doi|dat|set|chuyen)\s+(?:mac\s+dinh|cli|harness)\s+(?:sang|thanh|ve)\s+(.+)$/,
  );
  if (harnessMatch) {
    const target = stripOuterPunctuation(harnessMatch[1]!);
    if (target === 'auto' || target === 'tu dong') {
      return {
        defaultHarness: 'auto',
        preferredModel: null,
        description: 'Đã đổi CLI mặc định của project → `auto` (gỡ ghim model cũ).',
      };
    }
    const h = matchHarness(target);
    if (h) {
      return {
        defaultHarness: h.harness,
        preferredModel: null,
        description: `Đã đổi CLI mặc định của project → \`${h.harness}\` (gỡ ghim model cũ).`,
      };
    }
    // Also support "đổi mặc định sang opus" / "đổi mặc định sang orchestrator neon"
    const m = matchModelSpec(target);
    if (m) {
      if (m.rejectedNote) {
        return {
          rejectedReason: HAIKU_PIN_REJECT_MSG,
          description: HAIKU_PIN_REJECT_MSG,
        };
      }
      return {
        defaultHarness: m.harness,
        preferredModel: m.preferredModel,
        description: `Đã ghim mặc định project → \`${m.label}\` (CLI \`${m.harness}\`).`,
      };
    }
  }

  // Explicit pin model
  const pinMatch = norm.match(/^(?:ghim|pin)(?:\s+model)?\s+(.+)$/);
  if (pinMatch) {
    const target = stripOuterPunctuation(pinMatch[1]!);
    const m = matchModelSpec(target);
    if (m) {
      if (m.rejectedNote) {
        return {
          rejectedReason: HAIKU_PIN_REJECT_MSG,
          description: HAIKU_PIN_REJECT_MSG,
        };
      }
      return {
        defaultHarness: m.harness,
        preferredModel: m.preferredModel,
        description: `Đã ghim model \`${m.label}\` (CLI \`${m.harness}\`) cho project.`,
      };
    }
  }

  return null;
}

function applyModifierToken(rawToken: string, state: {
  overrides: NaturalTaskOverrides;
  hasExplicitTier: boolean;
  matchedCount: number;
  modelOrHarnessCount: number;
}): boolean {
  let token = stripOuterPunctuation(normalizeText(rawToken));
  if (!token) return false;

  // Strip optional leading verb inside chained tokens
  token = token.replace(/^(?:xai|dung|chay|che\s+do|mode|use|with)\s+/, '').trim();
  // Strip optional trailing per-turn scope phrase
  token = token
    .replace(
      /\s+(?:cho\s+(?:prompt|promt|cau|luot|tin|task|yeu cau)\s+nay|luot\s+nay|for\s+this\s+(?:prompt|turn|message|task)|this\s+turn)$/,
      '',
    )
    .trim();
  if (!token) return false;

  // Check explicit model spec (e.g. "opus", "orchestrator neon")
  const model = matchModelSpec(token);
  if (model) {
    state.overrides.harness = model.harness;
    state.overrides.preferredModel = model.preferredModel;
    if (!state.hasExplicitTier && model.defaultTier) {
      state.overrides.requestedTier = model.defaultTier;
    }
    if (model.splitStrategy && !state.overrides.splitStrategy) {
      state.overrides.splitStrategy = model.splitStrategy;
    }
    if (model.rejectedNote && !state.overrides.rejectedNotes.includes(model.rejectedNote)) {
      state.overrides.rejectedNotes.push(model.rejectedNote);
    }
    state.overrides.labels.push(model.label);
    state.matchedCount += 1;
    state.modelOrHarnessCount += 1;
    return true;
  }

  // Check harness (e.g. "claude", "agy", "codex")
  const harness = matchHarness(token);
  if (harness) {
    state.overrides.harness = harness.harness;
    state.overrides.preferredModel = null;
    if (!state.hasExplicitTier) {
      state.overrides.requestedTier = 'auto';
    }
    state.overrides.labels.push(harness.label);
    state.matchedCount += 1;
    state.modelOrHarnessCount += 1;
    return true;
  }

  // Check explicit tier (e.g. "bậc cao", "tier high", "bậc medium")
  const tierMatch = token.match(/^(?:bac|tier)\s+(.+)$/);
  if (tierMatch) {
    const tier = parseTierValue(tierMatch[1]!);
    if (tier) {
      state.overrides.requestedTier = tier;
      state.hasExplicitTier = true;
      state.overrides.labels.push(`tier=${tier}`);
      state.matchedCount += 1;
      return true;
    }
  }

  // Check workflow / mode
  if (/^(?:chi\s+doc|plan(?:\s+thoi)?|read[\s-]?only)$/.test(token)) {
    state.overrides.mode = 'plan';
    state.overrides.workflow = 'plan';
    state.overrides.labels.push('plan');
    state.matchedCount += 1;
    return true;
  }
  if (/^(?:grill(?:\s+me)?|hoi\s+nguoc)$/.test(token)) {
    state.overrides.mode = 'plan';
    state.overrides.workflow = 'grill';
    state.overrides.labels.push('grill');
    state.matchedCount += 1;
    return true;
  }
  if (/^(?:goal)$/.test(token)) {
    state.overrides.workflow = 'goal';
    state.overrides.labels.push('goal');
    state.matchedCount += 1;
    return true;
  }
  if (/^(?:decompose|chia\s+nho|chia\s+task|song\s+song)$/.test(token)) {
    state.overrides.mode = 'plan';
    state.overrides.workflow = 'decompose';
    state.overrides.labels.push('decompose');
    state.matchedCount += 1;
    return true;
  }

  // Check isolation
  if (/^(?:worktree|nhanh\s+rieng|git\s+worktree)$/.test(token)) {
    state.overrides.isolationMode = 'worktree';
    state.overrides.labels.push('worktree');
    state.matchedCount += 1;
    return true;
  }

  // Check split strategy
  if (/^(?:phased|chia\s+2\s+pha|chia\s+pha|2\s+pha)$/.test(token)) {
    state.overrides.splitStrategy = 'phased';
    state.overrides.labels.push('split=phased');
    state.matchedCount += 1;
    return true;
  }
  if (/^(?:single|1\s+luot|mot\s+luot)$/.test(token)) {
    state.overrides.splitStrategy = 'single';
    state.overrides.labels.push('split=single');
    state.matchedCount += 1;
    return true;
  }

  return false;
}

/**
 * Splits a directive segment like "opus + worktree + chỉ đọc" or "claude bậc cao"
 * into normalized tokens and attempts to parse every token.
 */
function parseDirectiveSegment(segment: string): NaturalTaskOverrides | null {
  const cleaned = stripOuterPunctuation(
    normalizeText(segment).replace(
      /\s+(?:cho\s+(?:prompt|promt|cau|luot|tin|task|yeu cau)\s+nay|luot\s+nay|for\s+this\s+(?:prompt|turn|message|task)|this\s+turn)$/,
      '',
    ),
  );
  if (!cleaned) return null;
  if (/(?:\+|\/|;|,|\b(?:va|voi|kem|and))$/.test(cleaned)) return null;

  const state: {
    overrides: NaturalTaskOverrides;
    hasExplicitTier: boolean;
    matchedCount: number;
    modelOrHarnessCount: number;
  } = {
    overrides: { labels: [], rejectedNotes: [] },
    hasExplicitTier: false,
    matchedCount: 0,
    modelOrHarnessCount: 0,
  };

  // First try splitting by explicit separators: +, /, ;, comma, và, với, kèm
  const parts = cleaned
    .split(/\s*(?:\+|\/|;|,|\bva\b|\bvoi\b|\bkem\b|\band\b)\s*/)
    .map((p) => p.trim())
    .filter(Boolean);

  let allMatched = parts.length > 0;
  for (const part of parts) {
    if (applyModifierToken(part, state)) continue;
    // Try peeling a trailing modifier like "claude bac cao" or "opus chi doc" or "claude worktree"
    const subMatch = part.match(
      /^(.+?)\s+((?:bac|tier)\s+\S+(?:\s+\S+)?|chi\s+doc|plan(?:\s+thoi)?|read[\s-]?only|grill(?:\s+me)?|hoi\s+nguoc|goal|decompose|chia\s+nho|chia\s+task|song\s+song|worktree|nhanh\s+rieng|phased|chia\s+2\s+pha|chia\s+pha|2\s+pha|single|1\s+luot)$/,
    );
    if (subMatch) {
      // Apply explicit tier/modifier first or model first; tier flag ensures explicit tier wins.
      const subParts: string[] = [subMatch[1]!, subMatch[2]!];
      let headMatched = applyModifierToken(subParts[0]!, state);
      if (!headMatched) {
        // Handle 2 chained trailing modifiers, e.g. "claude worktree chi doc"
        const inner = subParts[0]!.match(
          /^(.+?)\s+((?:bac|tier)\s+\S+|chi\s+doc|plan(?:\s+thoi)?|read[\s-]?only|grill(?:\s+me)?|hoi\s+nguoc|goal|decompose|chia\s+nho|chia\s+task|song\s+song|worktree|nhanh\s+rieng|phased|chia\s+2\s+pha|chia\s+pha|2\s+pha|single|1\s+luot)$/,
        );
        if (inner) {
          headMatched = applyModifierToken(inner[1]!, state) && applyModifierToken(inner[2]!, state);
        }
      }
      const tailMatched = applyModifierToken(subParts[1]!, state);
      if (headMatched && tailMatched) continue;
    }
    allMatched = false;
    break;
  }

  if (!allMatched || state.matchedCount === 0 || state.modelOrHarnessCount > 1) return null;
  return state.overrides;
}

const LEAD_DIRECTIVE_VERB_RE =
  /^(?:(?:hãy|hay)\s+)?(?:xài|xai|dùng|dung|chạy|chay|chuyển\s+sang|chuyen\s+sang|đổi\s+sang|doi\s+sang|use|run\s+with|with)\s+/i;

function tryParseLeadingDirective(raw: string): { overrides: NaturalTaskOverrides; rest: string } | null {
  const verbMatch = raw.match(LEAD_DIRECTIVE_VERB_RE);
  if (!verbMatch) return null;

  const afterVerb = raw.slice(verbMatch[0].length);
  if (!afterVerb.trim()) return null;

  // Candidate 1: explicit scope phrase ends the directive ("xài opus cho prompt này, ...", "xài opus cho promt này ...")
  const scopeMatch = afterVerb.match(
    /^([\s\S]{1,120}?)\s+(?:cho\s+(?:prompt|promt|câu|cau|lượt|luot|tin|task|yêu\s+cầu|yeu\s+cau)\s+này|lượt\s+này|luot\s+nay|for\s+this\s+(?:prompt|turn|message|task)|this\s+turn)(?:[\s,.:;\-–—]+([\s\S]*)|$)/i,
  );
  if (scopeMatch) {
    const overrides = parseDirectiveSegment(scopeMatch[1]!);
    if (overrides) {
      return { overrides, rest: (scopeMatch[2] ?? '').trim() };
    }
  }

  // Candidate 2: delimiter separates directive from prompt (comma, colon, semicolon, newline, dash)
  // Support multiple comma-separated modifiers too, e.g. "xài opus, worktree: review repo"
  const delimPositions: number[] = [];
  for (let i = 0; i < Math.min(afterVerb.length, 120); i += 1) {
    const ch = afterVerb[i];
    if (ch === ',' || ch === ':' || ch === ';' || ch === '\n') {
      delimPositions.push(i);
    } else if ((ch === '-' || ch === '–' || ch === '—') && i > 0 && afterVerb[i - 1] === ' ' && afterVerb[i + 1] === ' ') {
      delimPositions.push(i);
    }
  }
  for (let idx = delimPositions.length - 1; idx >= 0; idx -= 1) {
    const pos = delimPositions[idx]!;
    const seg = afterVerb.slice(0, pos).trim();
    const overrides = parseDirectiveSegment(seg);
    if (overrides) {
      const rest = afterVerb.slice(pos + 1).replace(/^[\s,.:;\-–—]+/, '').trim();
      return { overrides, rest };
    }
  }

  // Candidate 3: purpose preposition ("xài orchestrator neon để fix bug", "dùng claude thì chạy 3 bậc" -> guard "thì"?)
  const prepMatch = afterVerb.match(/^([\s\S]{1,80}?)\s+(?:để|de|to)\s+([\s\S]+)$/i);
  if (prepMatch) {
    const overrides = parseDirectiveSegment(prepMatch[1]!);
    if (overrides) {
      return { overrides, rest: prepMatch[2]!.trim() };
    }
  }

  // Candidate 4: bare directive with no prompt ("xài opus", "xài orchestrator neon")
  const wholeOverrides = parseDirectiveSegment(afterVerb);
  if (wholeOverrides) {
    return { overrides: wholeOverrides, rest: '' };
  }

  // Candidate 5: longest valid whitespace-separated directive prefix
  // (e.g. "xài claude review code này", "xài orchestrator neon sửa lỗi auth")
  const QUESTION_OR_COMPARE_CONNECTOR_RE =
    /^(?:thi|co|la|voi|hay|hoac|cai nao|duoc khong|tot hon|hon|vs|or|is|are|better|cost|expensive)\b/;
  const wsMatches: number[] = [];
  const wsRe = /\s+/g;
  let m: RegExpExecArray | null;
  let wordCount = 0;
  while ((m = wsRe.exec(afterVerb)) !== null && m.index <= 60 && wordCount < 6) {
    wsMatches.push(m.index);
    wordCount += 1;
  }
  for (let idx = wsMatches.length - 1; idx >= 0; idx -= 1) {
    const pos = wsMatches[idx]!;
    const seg = afterVerb.slice(0, pos).trim();
    const rest = afterVerb.slice(pos).trim();
    if (!seg || !rest) continue;
    const overrides = parseDirectiveSegment(seg);
    if (!overrides) continue;
    if (QUESTION_OR_COMPARE_CONNECTOR_RE.test(normalizeText(rest))) {
      return null;
    }
    return { overrides, rest };
  }

  return null;
}

const NEGATION_BEFORE_VERB_RE =
  /(?:^|[\s,;.:!?(])(?:không|khong|ko|đừng|chớ|chưa|don't|don’t|dont|do not|never|not)(?:\s+(?:được|nên|cần|muốn|phải|to))?\s*$/i;

function tryParseTrailingDirective(raw: string): { overrides: NaturalTaskOverrides; rest: string } | null {
  // Parenthesized suffix: "review repo (xài opus cho prompt này)" or "review repo (dùng claude)"
  const parenMatch = raw.match(
    /^([\s\S]+?)\s*\(\s*(?:xài|xai|dùng|dung|chạy|chay|use|run\s+with)\s+([^)]{1,100})\s*\)\s*$/i,
  );
  if (parenMatch) {
    const overrides = parseDirectiveSegment(parenMatch[2]!);
    if (overrides) {
      return { overrides, rest: parenMatch[1]!.trim() };
    }
  }

  // Unparenthesized suffix: "review 4 repo, xài opus" or "fix auth - dùng orchestrator neon".
  // Mid-sentence mentions ("app này đang dùng codex") stay part of the prompt: the verb must follow
  // punctuation, or the directive must carry an explicit per-turn scope ("... cho prompt này").
  const verbRe = /(?<=[\s,;.:!?\-–—])(?:xài|xai|dùng|dung|chạy|chay|use|run\s+with)\s+/gi;
  for (let m = verbRe.exec(raw); m !== null; m = verbRe.exec(raw)) {
    const before = raw.slice(0, m.index);
    const segment = raw.slice(m.index + m[0].length).trim();
    if (!segment || segment.length > 100 || segment.includes('\n')) continue;
    const afterPunctuation = /(?:[,;.:!?\n]|\s[-–—])[ \t]*$/.test(before);
    if (!afterPunctuation && !EXPLICIT_SCOPE_RE.test(normalizeText(segment))) continue;
    if (NEGATION_BEFORE_VERB_RE.test(before.normalize('NFC'))) continue;
    const overrides = parseDirectiveSegment(segment);
    if (overrides) {
      const rest = before.replace(/[\s,;:.\-–—]+$/, '').trim();
      if (rest) return { overrides, rest };
    }
  }

  return null;
}

function buildEmptyPromptHint(overrides: NaturalTaskOverrides): string {
  const labelText = overrides.labels.length > 0 ? ` (${overrides.labels.join(', ')})` : '';
  return [
    `Bạn chưa kèm nội dung yêu cầu sau chỉ thị${labelText}.`,
    '- Để chạy **1 lượt**: ví dụ `xài opus cho prompt này, review repo này`',
    '- Để đổi **mặc định lâu dài** cho project: ví dụ `ghim opus` hoặc `đổi mặc định sang claude`',
  ].join('\n');
}

export function parseNaturalLanguageIntent(
  rawContent: string,
  options: ParseNaturalIntentOptions = {},
): ParsedNaturalIntent {
  const content = rawContent.trim();
  if (!content) {
    return { kind: 'task', cleanedPrompt: '' };
  }

  // Do not interpret slash commands sent literally; Discord handles those separately.
  if (content.startsWith('/')) {
    return { kind: 'task', cleanedPrompt: content };
  }

  const hasAttachments = Boolean(options.hasAttachments);

  // 1) Standalone slash commands (only when no attachments)
  if (!hasAttachments) {
    const slash = parseStandaloneSlash(content);
    if (slash) {
      return { kind: 'slash', slashCommand: slash, cleanedPrompt: '' };
    }
  }

  // 2) Persistent project setting commands (only when no attachments)
  if (!hasAttachments) {
    const setting = parseSettingUpdate(content);
    if (setting) {
      return { kind: 'setting', settingUpdate: setting, cleanedPrompt: '' };
    }
  }

  // 3) False-positive guard for questions discussing models/CLIs
  const norm = normalizeText(content);
  if (QUESTION_LEAD_RE.test(norm) && !EXPLICIT_SCOPE_RE.test(norm)) {
    return { kind: 'task', cleanedPrompt: content };
  }

  // 4) Leading or trailing per-turn directives
  const parsed = tryParseLeadingDirective(content) ?? tryParseTrailingDirective(content);
  if (!parsed) {
    return { kind: 'task', cleanedPrompt: content };
  }

  if (!parsed.rest && !hasAttachments) {
    return {
      kind: 'task',
      taskOverrides: parsed.overrides,
      cleanedPrompt: '',
      emptyPromptHint: buildEmptyPromptHint(parsed.overrides),
    };
  }

  return {
    kind: 'task',
    taskOverrides: parsed.overrides,
    cleanedPrompt: parsed.rest,
  };
}
