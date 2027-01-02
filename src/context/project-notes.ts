import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import {
  MAX_PERSONAL_MEMORY_CHARS,
  PROJECT_ARCHIVE_FILE,
  SAVED_DATE_RE,
  formatMemoryDocument,
  loadPersonalMemory,
  normalizeForSimilarity,
  validatePersonalMemoryText,
  writeFileAtomic,
} from './personal-memory.ts';

/** Up to this size a project's notes are sent whole; above it only the ones that fit the request. */
export const PROJECT_NOTES_PROMPT_CHARS = 2500;
const ALWAYS_SENT_NEWEST_NOTES = 5;
/** Room kept for rules, which rarely share a word with the request they apply to. */
const RULES_PROMPT_CHARS = 1200;
const FOLLOW_UP_PROMPT_CHARS = 1000;
const RULE_RE = /^\[rule\]|^không được |không bao giờ|tuyệt đối|cấm |\b(?:never|must not|do not)\b/i;

const USAGE_FILE = 'MEMORY.usage.json';
const BACKUP_FILE = 'MEMORY.before-tidy.json';
const RETIRED_FILE = 'MEMORY.retired.md';
const MAX_ASKS_PER_NOTE = 5;
const MIN_NOTES_TO_TIDY = 8;
const MAX_TIDY_PROMPT_NOTE_CHARS = 12_000;

interface NoteFiles {
  archived: string[];
  current: string[];
}

interface NoteUsage {
  /** Notes saved since the last tidy. */
  newNotes: number;
  /** By normalized note text: how often it helped, and the latest requests it helped with. */
  notes: Record<string, { uses: number; asks: string[] }>;
}

function besideMemory(memoryPath: string, file: string): string {
  return path.join(path.dirname(memoryPath), file);
}

function loadNotes(memoryPath: string): NoteFiles {
  const current = loadPersonalMemory(memoryPath)?.entries ?? [];
  const archived = loadPersonalMemory(besideMemory(memoryPath, PROJECT_ARCHIVE_FILE))?.entries ?? [];
  return { archived: archived.filter((e) => !current.includes(e)), current };
}

function saveNotes(memoryPath: string, notes: NoteFiles): void {
  const archived = [...notes.archived];
  const current = [...notes.current];
  while (current.length > 1 && formatMemoryDocument(current).trim().length > MAX_PERSONAL_MEMORY_CHARS) {
    archived.push(current.shift()!);
  }
  const archivePath = besideMemory(memoryPath, PROJECT_ARCHIVE_FILE);
  // Archive first, so a crash in between duplicates notes instead of losing them.
  if (archived.length > 0 || fs.existsSync(archivePath)) {
    writeFileAtomic(archivePath, archived.map((e) => `- ${e}\n`).join(''));
  }
  writeFileAtomic(memoryPath, formatMemoryDocument(current));
}

/** Attachment and video blocks follow the user's words and say nothing about what was asked. */
const PROMPT_BLOCKS_RE = /\[(?:VIDEOS|DISCORD_IMAGE_ATTACHMENTS|DISCORD_FILE_ATTACHMENTS|SKIPPED_DISCORD_ATTACHMENTS)\][\s\S]*$/;

/** What the bot writes for a message that has attachments and no text. */
const ATTACHMENT_ONLY_RE = /^Hãy (?:xem|đọc) và phân tích (?:video và các file|các hình ảnh và file|file|hình ảnh) đính kèm\.$/;

/** The user's own words, ready to keep; empty when too short to say what a note is good for. */
function cleanAsk(text: string): string {
  const ask = text.replace(PROMPT_BLOCKS_RE, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  // "ok, continue" says nothing about what the note is good for.
  return ask.split(' ').length >= 4 && !ATTACHMENT_ONLY_RE.test(ask) ? ask : '';
}

function loadUsage(memoryPath: string): NoteUsage {
  try {
    const raw = JSON.parse(fs.readFileSync(besideMemory(memoryPath, USAGE_FILE), 'utf8')) as Partial<NoteUsage>;
    const notes = raw.notes ?? {};
    // Earlier versions kept the attachment blocks too.
    for (const entry of Object.values(notes)) entry.asks = (entry.asks ?? []).map(cleanAsk).filter(Boolean);
    return { newNotes: Number(raw.newNotes) || 0, notes };
  } catch {
    // Missing or damaged: usage only improves the ranking, so start over.
    return { newNotes: 0, notes: {} };
  }
}

function saveUsage(memoryPath: string, usage: NoteUsage): void {
  const { archived, current } = loadNotes(memoryPath);
  const known = new Set([...archived, ...current].map(normalizeForSimilarity));
  const notes = Object.fromEntries(Object.entries(usage.notes).filter(([key]) => known.has(key)));
  writeFileAtomic(besideMemory(memoryPath, USAGE_FILE), `${JSON.stringify({ ...usage, notes }, null, 1)}\n`);
}

function noteWords(text: string): Set<string> {
  const plain = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
  const words = plain.match(/[a-z0-9]+/g) ?? [];
  // Pairs matter in Vietnamese: "bộ" and "nhớ" are common, "bộ nhớ" is a topic.
  const pairs = words.slice(1).map((word, i) => `${words[i]} ${word}`);
  return new Set([...words.filter((w) => w.length > 1), ...pairs]);
}

/**
 * Relevance of each note to the request: rare words in the note itself, plus words of earlier
 * requests it helped with. The latter finds notes that say the same thing in other words, and
 * brings up together the notes that were useful together.
 */
function scoreNotes(notes: readonly string[], usage: NoteUsage, prompt: string): number[] {
  const words = notes.map(noteWords);
  const asks = new Map<string, Set<string>>();
  const asksOf = notes.map((note) => {
    const list = usage.notes[normalizeForSimilarity(note)]?.asks ?? [];
    for (const ask of list) if (!asks.has(ask)) asks.set(ask, noteWords(ask));
    return list.map((ask) => asks.get(ask)!);
  });
  const weights = [...noteWords(prompt)].map((word) => {
    const seen = words.filter((w) => w.has(word)).length;
    const asked = [...asks.values()].filter((w) => w.has(word)).length;
    return {
      word,
      own: seen > 0 ? Math.log(notes.length / seen) : 0,
      // Chat filler shows up in most requests, so it weighs next to nothing here.
      learned: asked > 0 ? Math.log(asks.size / asked) : 0,
    };
  });
  return notes.map((_, i) => weights.reduce((sum, { word, own, learned }) => {
    if (words[i]!.has(word)) return sum + own;
    return asksOf[i]!.some((ask) => ask.has(word)) ? sum + learned : sum;
  }, 0));
}

const sizeOf = (list: readonly string[]) => list.reduce((n, e) => n + e.length + 3, 0);

function pickNotes(notes: readonly string[], usage: NoteUsage, prompt: string, seen: ReadonlySet<string>): string[] {
  if (sizeOf(notes) <= PROJECT_NOTES_PROMPT_CHARS) return notes.filter((e) => !seen.has(e));
  const followUp = seen.size > 0;
  const rules = new Set<string>();
  // Newest first, so the cap drops the oldest rules; those still compete as ordinary notes.
  for (const note of notes.filter((e) => RULE_RE.test(e)).reverse()) {
    if (sizeOf([...rules, note]) <= RULES_PROMPT_CHARS) rules.add(note);
  }
  const scores = scoreNotes(notes, usage, prompt);
  const ranked = notes
    .map((note, index) => ({
      note,
      index,
      score: scores[index]!,
      first: rules.has(note) ? 2 : Number(!followUp && index >= notes.length - ALWAYS_SENT_NEWEST_NOTES),
    }))
    // In a running session a match must be worth at least one word found in no other note.
    .filter((n) => !seen.has(n.note) && (n.first > 0 || (followUp ? n.score >= Math.log(notes.length) : n.score > 0)))
    .sort((a, b) => b.first - a.first || b.score - a.score || b.index - a.index);
  const budget = followUp ? FOLLOW_UP_PROMPT_CHARS : PROJECT_NOTES_PROMPT_CHARS;
  const picked: typeof ranked = [];
  let used = 0;
  for (const item of ranked) {
    const cost = item.note.length + 3;
    if (used + cost > budget) continue;
    picked.push(item);
    used += cost;
  }
  return picked.sort((a, b) => a.index - b.index).map((n) => n.note);
}

/**
 * Picks the project notes worth sending for this request, archived ones included: rules, the newest
 * few, then the most relevant ones. When some are left out, says where to read them.
 *
 * `seen` holds the notes the CLI session already has and gains the ones returned. Once it is not
 * empty, only unseen notes are picked, and only rules or clear matches when there are many.
 */
export function selectProjectNotes(
  projectMemoryPath: string,
  prompt: string,
  seen: Set<string> = new Set(),
): string | null {
  const { archived, current } = loadNotes(projectMemoryPath);
  const notes = [...archived, ...current];
  const followUp = seen.size > 0;
  const picked = pickNotes(notes, loadUsage(projectMemoryPath), prompt, seen);
  if (picked.length === 0) return null;
  for (const note of picked) seen.add(note);
  const lines = picked.map((e) => `- ${e}`);
  if (sizeOf(notes) <= PROJECT_NOTES_PROMPT_CHARS) return lines.join('\n');
  const files = [
    projectMemoryPath,
    ...(archived.length > 0 ? [besideMemory(projectMemoryPath, PROJECT_ARCHIVE_FILE)] : []),
  ].join(' and ');
  return [
    `Showing ${picked.length}${followUp ? ' more' : ''} of ${notes.length} notes. If past decisions may matter here, read the rest (never edit): ${files}`,
    ...lines,
  ].join('\n');
}

/** Remembers which notes helped with a request. `quotes` are the opening words of each note. */
export function recordNoteUse(projectMemoryPath: string, prompt: string, quotes: readonly string[]): number {
  const { archived, current } = loadNotes(projectMemoryPath);
  const keys = [...archived, ...current].map(normalizeForSimilarity);
  const ask = cleanAsk(redactSecrets(prompt));
  const usage = loadUsage(projectMemoryPath);
  const used = new Set(quotes.flatMap((quote) => {
    const start = normalizeForSimilarity(quote.replace(/^\s*[-*]\s+/, '').replace(/(?:…|\.{3})\s*$/, ''));
    const hits = start.length < 12 ? [] : keys.filter((key) => key.startsWith(start));
    return hits.length === 1 ? hits : [];
  }));
  for (const key of used) {
    const entry = usage.notes[key] ?? { uses: 0, asks: [] };
    entry.uses += 1;
    if (ask) entry.asks = [...entry.asks.filter((a) => a !== ask), ask].slice(-MAX_ASKS_PER_NOTE);
    usage.notes[key] = entry;
  }
  if (used.size > 0) saveUsage(projectMemoryPath, usage);
  return used.size;
}

/** Removes notes whose text is still exactly as saved; returns the ones removed. */
export function removeProjectNotes(projectMemoryPath: string, entries: readonly string[]): string[] {
  const { archived, current } = loadNotes(projectMemoryPath);
  const gone = new Set(entries);
  const removed = [...archived, ...current].filter((e) => gone.has(e));
  if (removed.length > 0) {
    saveNotes(projectMemoryPath, {
      archived: archived.filter((e) => !gone.has(e)),
      current: current.filter((e) => !gone.has(e)),
    });
  }
  return removed;
}

/** Counts notes saved since the last tidy; true once `threshold` is reached, which starts the count again. */
export function countNewNotes(projectMemoryPath: string, added: number, threshold: number): boolean {
  const usage = loadUsage(projectMemoryPath);
  usage.newNotes += added;
  const due = threshold > 0 && usage.newNotes >= threshold;
  if (due) usage.newNotes = 0;
  saveUsage(projectMemoryPath, usage);
  return due;
}

export function countHelpfulNotes(projectMemoryPath: string): number {
  return Object.keys(loadUsage(projectMemoryPath).notes).length;
}

/** The request that asks a worker to merge and retire notes, or null when there are too few. Rules are the owner's to change. */
export function buildTidyPrompt(projectMemoryPath: string): string | null {
  const { archived, current } = loadNotes(projectMemoryPath);
  const usage = loadUsage(projectMemoryPath);
  let notes = [...archived, ...current].filter((e) => !RULE_RE.test(e));
  while (sizeOf(notes) > MAX_TIDY_PROMPT_NOTE_CHARS) notes = notes.slice(1);
  if (notes.length < MIN_NOTES_TO_TIDY) return null;
  const helped = notes.flatMap((note, i) => {
    const uses = usage.notes[normalizeForSimilarity(note)]?.uses ?? 0;
    return uses > 0 ? [`${i + 1} (${uses}x)`] : [];
  });
  return [
    'Tidy the saved notes of this project so later sessions find what they need faster. Oldest first; the date is when a note was saved.',
    '',
    ...notes.map((note, i) => `${i + 1}. ${note}`),
    '',
    `Notes that helped earlier tasks: ${helped.join(', ') || 'none recorded yet'}.`,
    'Work from these notes alone: do not edit files or run commands. Put only change lines in "reply", one per line, in these exact forms:',
    'MERGE 3,7: one note <= 280 chars that keeps every fact, reason and number of the listed notes, in their language',
    'RETIRE 12: why it is no longer true or useful',
    'MERGE notes that say the same thing or update each other; when they conflict keep the newer fact. RETIRE only when a newer note replaces it or its time has passed, never because it looks unimportant.',
    'Leave every other note out. When nothing needs to change, reply "NONE". Do not return "memoryProposals" or "lessonProposals".',
  ].join('\n');
}

export interface TidyResult {
  merged: number;
  retired: number;
  /** Set when the whole tidy was dropped. */
  rejected?: string;
}

/**
 * Applies a tidy reply. Lines that lose or invent something are skipped, and all of it is dropped
 * when a note would no longer be found for a request it has helped with. Undone by `undoTidy`.
 */
export function applyTidy(projectMemoryPath: string, tidyPrompt: string, reply: string, now: Date = new Date()): TidyResult {
  const before = loadNotes(projectMemoryPath);
  const usage = loadUsage(projectMemoryPath);
  const notes = [...before.archived, ...before.current];
  const listed = new Map([...tidyPrompt.matchAll(/^(\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2]!.trim()]));
  const replacement = new Map<string, string | null>();
  const result: TidyResult = { merged: 0, retired: 0 };
  const maxRetired = Math.floor(notes.length / 4);
  const numbersIn = (text: string) => text.match(/\d+/g) ?? [];

  for (const [, kind, ids, rest] of reply.matchAll(/^\s*[-*]?\s*(MERGE|RETIRE)\s+(\d+(?:\s*,\s*\d+)*)\s*:\s*(.+)$/gm)) {
    const sources = [...new Set(ids!.split(',').map((id) => listed.get(Number(id)) ?? ''))]
      .sort((a, b) => notes.indexOf(a) - notes.indexOf(b));
    // Skips notes edited meanwhile, already handled, or made a rule.
    if (sources.some((s) => !notes.includes(s) || replacement.has(s) || RULE_RE.test(s))) continue;
    if (kind === 'RETIRE') {
      if (sources.some((s) => usage.notes[normalizeForSimilarity(s)]) || result.retired + sources.length > maxRetired) continue;
      for (const source of sources) replacement.set(source, null);
      result.retired += sources.length;
      continue;
    }
    if (sources.length < 2) continue;
    const newest = sources.at(-1)!;
    const text = rest!.trim().replace(SAVED_DATE_RE, '');
    const dated = `${text}${SAVED_DATE_RE.exec(newest)?.[0] ?? ''}`;
    const known = new Set(sources.flatMap(numbersIn));
    if (RULE_RE.test(text) || /^\[/.test(text) || dated.length > sizeOf(sources) || numbersIn(text).some((n) => !known.has(n))) continue;
    let merged: string;
    try {
      merged = validatePersonalMemoryText(dated);
    } catch {
      continue;
    }
    if (notes.includes(merged) && !sources.includes(merged)) continue;
    for (const source of sources) replacement.set(source, merged);
    result.merged += sources.length;
  }
  if (replacement.size === 0) return result;

  const lastSource = new Map([...replacement].map(([source, target]) => [target, source]));
  const rewrite = (list: string[]) => list.flatMap((note) => {
    if (!replacement.has(note)) return [note];
    const target = replacement.get(note)!;
    // A merged note takes the place of its newest source.
    return target !== null && lastSource.get(target) === note ? [target] : [];
  });
  const after = { archived: rewrite(before.archived), current: rewrite(before.current) };
  const nextUsage: NoteUsage = { ...usage, notes: { ...usage.notes } };
  for (const [source, target] of replacement) {
    const old = usage.notes[normalizeForSimilarity(source)];
    if (!old || target === null) continue;
    const key = normalizeForSimilarity(target);
    const kept = nextUsage.notes[key] ?? { uses: 0, asks: [] };
    nextUsage.notes[key] = { uses: kept.uses + old.uses, asks: [...new Set([...kept.asks, ...old.asks])].slice(-MAX_ASKS_PER_NOTE) };
  }

  const afterNotes = [...after.archived, ...after.current];
  for (const note of notes) {
    for (const ask of usage.notes[normalizeForSimilarity(note)]?.asks ?? []) {
      const target = replacement.get(note) ?? note;
      if (pickNotes(notes, usage, ask, new Set()).includes(note) && !pickNotes(afterNotes, nextUsage, ask, new Set()).includes(target)) {
        return { merged: 0, retired: 0, rejected: `"${note.slice(0, 60)}" would no longer be found for "${ask.slice(0, 60)}"` };
      }
    }
  }

  writeFileAtomic(besideMemory(projectMemoryPath, BACKUP_FILE), `${JSON.stringify({ before, after, usage }, null, 1)}\n`);
  const day = now.toLocaleDateString('sv-SE');
  fs.appendFileSync(
    besideMemory(projectMemoryPath, RETIRED_FILE),
    [...replacement].map(([source, target]) => `- [${day}] ${source}${target ? ` => ${target}` : ''}\n`).join(''),
    'utf8',
  );
  saveNotes(projectMemoryPath, after);
  saveUsage(projectMemoryPath, nextUsage);
  return result;
}

/** Puts back what the latest tidy merged or retired, keeping every later change. Null when there is none. */
export function undoTidy(projectMemoryPath: string): number | null {
  const backupPath = besideMemory(projectMemoryPath, BACKUP_FILE);
  if (!fs.existsSync(backupPath)) return null;
  const { before, after, usage } = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as {
    before: NoteFiles;
    after: NoteFiles;
    usage: NoteUsage;
  };
  const now = loadNotes(projectMemoryPath);
  const beforeAll = new Set([...before.archived, ...before.current]);
  const afterAll = new Set([...after.archived, ...after.current]);
  const nowAll = new Set([...now.archived, ...now.current]);
  // Gone because of the tidy, or still there: anything else was removed by hand since.
  const restore = (list: string[]) => list.filter((e) => !afterAll.has(e) || nowAll.has(e));
  const added = (list: string[]) => list.filter((e) => !beforeAll.has(e) && !afterAll.has(e));
  saveNotes(projectMemoryPath, {
    archived: [...restore(before.archived), ...added(now.archived)],
    current: [...restore(before.current), ...added(now.current)],
  });
  const current = loadUsage(projectMemoryPath);
  saveUsage(projectMemoryPath, { newNotes: current.newNotes, notes: { ...usage.notes, ...current.notes } });
  fs.rmSync(backupPath);
  return [...beforeAll].filter((e) => !afterAll.has(e)).length;
}
