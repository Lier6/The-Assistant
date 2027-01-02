/**
 * Per-project Hot-Repo Radar: search profile proposed from local files, approved by the owner,
 * then used to pick repos. Only approved topic terms ever reach GitHub.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoreCliAdapter, CoreRadarItem } from '../adapters/core-cli-adapter.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore, ProjectRecord } from '../store/sqlite-store.ts';
import { DEFAULT_RADAR_LANG, isRadarItemAllowed, isVietnamese } from './radar-localize.ts';

export const RADAR_PROJECT_MAX_TOPICS = 3; // one GitHub search per topic, up to three pages
export const RADAR_PROJECT_MAX_READMES = 5;
export const RADAR_PROJECT_MAX_PICKS = 2;
export const RADAR_PROJECT_RETRY_MS = 24 * 3_600_000;
/** How long a repo that failed the local filter stays out of this project's scans. */
export const RADAR_PROJECT_REJECT_TTL_MS = 30 * 24 * 3_600_000;

const MAX_KEYWORDS = 6;
const MAX_SOURCE_BYTES = 64 * 1024;
const TERM_RE = /^[a-z0-9][a-z0-9._+-]{1,40}$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEPS_SECTION = 'Dependencies (package.json)';
/** GitHub topic format. */
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
/** The title and intro say what a project is; later sections also name its tools. */
const INTRO_WEIGHT = 3;
/** A topic needs at least this share of the best topic's score. */
const MIN_TOPIC_SHARE = 0.25;
const DEFAULT_AVOID = ['awesome', 'awesome-list', 'tutorial', 'course', 'boilerplate'];

/** Public tech vocabulary. Nothing outside it (and package.json keywords) is ever proposed. */
const VOCABULARY: ReadonlyArray<[term: string, pattern: RegExp, weight?: number]> = [
  ['sqlite', /\bsqlite\b|\bfts5\b/gi],
  ['postgresql', /\bpostgres(ql)?\b/gi],
  ['redis', /\bredis\b/gi],
  // Mentioning a chat app is not enough: many projects only say where their channel is.
  ['discord-bot', /\bdiscord[\s_-]*(bots?|slash|gateway|apps?)\b|\bbot discord\b|\bdiscord\.?js\b/gi],
  ['telegram-bot', /\btelegram[\s_-]*bots?\b|\bbot telegram\b|\btelegraf\b/gi],
  ['mcp', /\bmcp\b|model context protocol/gi],
  ['ai-agent', /\b(ai )?agents?\b/gi],
  ['llm', /\bllms?\b/gi],
  ['rag', /\brag\b|retrieval.augmented/gi],
  ['cloudflare-workers', /cloudflare|\bwrangler\b/gi],
  ['hono', /\bhono\b/gi],
  ['react', /\breact\b/gi],
  ['nextjs', /\bnext\.?js\b/gi],
  ['vue', /\bvue(\.js)?\b/gi],
  ['svelte', /\bsvelte\b/gi],
  ['vite', /\bvite\b/gi],
  ['tailwindcss', /\btailwind(css)?\b/gi],
  ['threejs', /\bthree\.?js\b|^three$/gi],
  ['playwright', /\bplaywright\b/gi],
  ['fastapi', /\bfastapi\b/gi],
  ['django', /\bdjango\b/gi],
  ['docker', /\bdocker\b/gi],
  ['systemd', /\bsystemd\b/gi],
  ['self-hosted', /self.hosted/gi],
  ['game-development', /\bgame(s|play|dev)?\b|\bphaser\b|\bgodot\b/gi],
  ['3d-printing', /3d.print|\bstl\b|\b3mf\b/gi],
  ['cad', /\bcad\b|\bcadquery\b|\breplicad\b|opencascade/gi],
  ['openscad', /openscad/gi],
  ['slicer', /slicer\b|\bslicing\b/gi],
  ['gcode', /\bg-?code\b/gi],
  ['web-scraping', /scrap(e|er|ing)\b|\bcrawler\b/gi],
  ['ecommerce', /\be.?commerce\b|shopping cart|storefront/gi],
  ['automation', /\bautomation\b/gi, 0.6],
  ['cli', /\bcli\b|command.line/gi, 0.5],
  ['typescript', /\btypescript\b/gi, 0.3],
  ['nodejs', /\bnode(\.js|js)?\b/gi, 0.3],
  ['python', /\bpython\b/gi, 0.3],
];

/** How a project is built, not what it is about: search topics only when nothing better was found. */
const GENERIC_TERMS = new Set(['automation', 'cli', 'typescript', 'nodejs', 'python']);
/** Words of the public vocabulary ("3d", "bot"): a private name that equals one is no secret inside a longer term. */
const PUBLIC_WORDS = new Set(VOCABULARY.flatMap(([term]) => term.split('-')));

export interface RadarSearchTopic {
  term: string;
  /** README heading (or package.json) that made this topic relevant; empty when the owner chose it. Stays local. */
  section: string;
}

export interface ProjectRadarProfile {
  topics: RadarSearchTopic[];
  keywords: string[];
  avoid: string[];
}

export interface ProjectRadarState {
  enabled: boolean;
  approved: ProjectRadarProfile | null;
  draft: { id: string; profile: ProjectRadarProfile } | null;
  lastScanMs: number;
  nextDueMs: number;
  /** Repos the local filter dropped (lower-cased name -> expiry ms), so they don't fill every scan. */
  rejected: Record<string, number>;
}

export interface ProjectRadarPick extends CoreRadarItem {
  /** Human sentence: which part of the project this repo may help. */
  helps: string;
}

const stateKey = (projectId: string): string => `radar_project:${projectId}`;

export function loadProjectRadarState(store: AssistantStore, projectId: string): ProjectRadarState {
  const empty: ProjectRadarState = { enabled: false, approved: null, draft: null, lastScanMs: 0, nextDueMs: 0, rejected: {} };
  try {
    return { ...empty, ...(JSON.parse(store.getDaemonState(stateKey(projectId)) ?? '{}') as Partial<ProjectRadarState>) };
  } catch {
    return empty;
  }
}

export function saveProjectRadarState(store: AssistantStore, projectId: string, state: ProjectRadarState): void {
  store.setDaemonState(stateKey(projectId), JSON.stringify(state));
}

/** Regular files only: a symlinked README could point at a secret. */
function readLocalFile(workdir: string, name: string): string {
  const file = path.join(workdir, name);
  try {
    if (!fs.lstatSync(file).isFile()) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(MAX_SOURCE_BYTES);
      return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function readPackageJson(workdir: string): { name: string; keywords: string[]; deps: string[] } {
  try {
    const raw = JSON.parse(readLocalFile(workdir, 'package.json')) as Record<string, unknown>;
    const record = (v: unknown) => (v && typeof v === 'object' ? Object.keys(v) : []);
    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      keywords: Array.isArray(raw.keywords) ? raw.keywords.filter((k): k is string => typeof k === 'string') : [],
      deps: [...record(raw.dependencies), ...record(raw.devDependencies)],
    };
  } catch {
    return { name: '', keywords: [], deps: [] };
  }
}

function splitReadmeSections(readme: string): Array<{ title: string; text: string; intro: boolean }> {
  const sections = [{ title: 'README', text: '', intro: true }];
  let fenced = false;
  for (const line of readme.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    // Code blocks hold commands to run, which say little about the subject.
    if (fenced) continue;
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      sections.push({ title: heading[2].replace(/[`*_[\]]/g, '').trim().slice(0, 80) || 'README', text: `${heading[2]}\n`, intro: heading[1] === '#' && sections.length === 1 });
    } else {
      sections[sections.length - 1].text += `${line}\n`;
    }
  }
  return sections;
}

/** Rejected repos that have not expired yet. */
export function activeRejectedRepos(state: ProjectRadarState, nowMs: number): Record<string, number> {
  return Object.fromEntries(Object.entries(state.rejected).filter(([, expiresMs]) => expiresMs > nowMs));
}

const squash = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Every project name, package name and folder that must never leave this machine. */
export function collectPrivateNames(projects: readonly ProjectRecord[]): string[] {
  const names = new Set<string>();
  for (const project of projects) {
    const pkg = readPackageJson(project.workdir).name;
    for (const raw of [project.name, path.basename(project.workdir), ...pkg.replace(/^@/, '').split('/')]) {
      const name = squash(raw);
      if (name) names.add(name);
    }
  }
  return [...names];
}

export function isPrivateTerm(term: string, privateNames: readonly string[]): boolean {
  const value = squash(term);
  if (privateNames.some((name) => value === name || (name.length >= 4 && value.includes(name)))) return true;
  // Short names only count as whole segments ("k7q" in "k7q-server"). Public words are exempt,
  // otherwise a folder called "3d" would block "3d-printing".
  const parts = term.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((_, from) =>
    parts.slice(from).some((__, count) => {
      const segment = parts.slice(from, from + count + 1).join('');
      return privateNames.includes(segment) && !PUBLIC_WORDS.has(segment);
    }));
}

/** Drop anything that is malformed or names a private thing. Applied at proposal and again at scan time. */
export function sanitizeProfile(profile: ProjectRadarProfile, privateNames: readonly string[]): ProjectRadarProfile {
  const safe = (term: string) =>
    TERM_RE.test(term) && !isPrivateTerm(term, privateNames) && redactSecrets(term) === term;
  return {
    topics: profile.topics.filter((t) => safe(t.term)).slice(0, RADAR_PROJECT_MAX_TOPICS),
    keywords: profile.keywords.filter(safe).slice(0, MAX_KEYWORDS),
    avoid: profile.avoid,
  };
}

/** Topics typed by the owner: at most three, GitHub format, nothing private. */
export function parseOwnerTopics(raw: string, privateNames: readonly string[]): { topics: string[]; invalid: string[] } {
  const terms = [...new Set(raw.split(',').map((t) => t.trim().toLowerCase().replace(/[\s_]+/g, '-')).filter(Boolean))];
  const ok = (t: string) => TOPIC_RE.test(t) && !isPrivateTerm(t, privateNames) && redactSecrets(t) === t;
  return { topics: terms.filter(ok), invalid: terms.filter((t) => !ok(t)) };
}

/** `ownerTopics` replace the proposed topics; the README then only supplies keywords. */
export function proposeProjectRadarProfile(
  workdir: string,
  privateNames: readonly string[],
  ownerTopics: readonly string[] = [],
): ProjectRadarProfile {
  const sections = splitReadmeSections(readLocalFile(workdir, 'README.md'));
  const pkg = readPackageJson(workdir);
  const found = new Map<string, { score: number; section: string }>();
  for (const [term, pattern, weight = 1] of VOCABULARY) {
    let total = 0;
    let best = { hits: 0, title: '' };
    for (const section of sections) {
      const hits = (section.text.match(pattern)?.length ?? 0) * (section.intro ? INTRO_WEIGHT : 1);
      total += hits;
      if (hits > best.hits) best = { hits, title: section.title };
    }
    // Dependency names are matched one by one; scoped private packages never become terms themselves.
    const inDeps = pkg.deps.some((dep) => dep.match(pattern) !== null);
    const score = (Math.min(total, 10) + (inDeps ? 3 : 0)) * weight;
    if (score > 0) found.set(term, { score, section: best.title || DEPS_SECTION });
  }
  for (const keyword of pkg.keywords) {
    const term = keyword.trim().toLowerCase().replace(/\s+/g, '-');
    if (!found.has(term)) found.set(term, { score: 3, section: 'Keywords (package.json)' });
  }
  const ranked = [...found.entries()]
    .filter(([term]) => TERM_RE.test(term) && !isPrivateTerm(term, privateNames))
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));

  const specific = ranked.filter(([term]) => TOPIC_RE.test(term) && !GENERIC_TERMS.has(term));
  const candidates = specific.length > 0 ? specific : ranked.filter(([term]) => TOPIC_RE.test(term));
  const topics = ownerTopics.length > 0
    ? ownerTopics.map((term) => ({ term, section: '' }))
    : candidates
      .filter(([, v]) => v.score >= candidates[0][1].score * MIN_TOPIC_SHARE)
      .slice(0, RADAR_PROJECT_MAX_TOPICS)
      .map(([term, v]) => ({ term, section: v.section }));

  return sanitizeProfile(
    {
      topics,
      keywords: ranked.map(([term]) => term).filter((term) => !topics.some((t) => t.term === term)),
      avoid: [...DEFAULT_AVOID],
    },
    privateNames,
  );
}

export function newDraftId(): string {
  return crypto.randomBytes(4).toString('hex');
}

export function formatProjectRadarProfile(projectName: string, profile: ProjectRadarProfile): string {
  return [
    `📡 **Hồ sơ Radar đề xuất — ${projectName}**`,
    '**Chủ đề** (chỉ những từ này được gửi lên GitHub):',
    ...profile.topics.map((t) => `• \`${t.term}\` — ${t.section ? `phần "${t.section}"` : 'bạn chọn'}`),
    `**Từ khoá** (lọc tại máy): ${profile.keywords.map((k) => `\`${k}\``).join(', ') || 'không có'}`,
    `**Tránh**: ${profile.avoid.join(', ') || 'không có'}`,
    'Chưa đúng ý? Tự chọn tối đa 3 chủ đề: `/radar profile topics:chủ-đề-1,chủ-đề-2`',
  ].join('\n');
}

/** "discord-bot" also matches "Discord bot", "discord_bot" and the plural. Expects lower-cased text. */
const mentions = (text: string, term: string): boolean => {
  const pattern = term.split(/[\s_-]+/).filter(Boolean).map((p) => p.replace(/[.+]/g, '\\$&')).join('[\\s_-]*');
  return new RegExp(`(^|[^a-z0-9])${pattern}s?($|[^a-z0-9])`).test(text);
};

/**
 * Keep at most two repos that are safe, allowed and clearly related; none is a valid answer.
 * `rejected` lists those that failed the filter, not good ones that merely missed the top two.
 */
export function selectProjectRadarPicks(
  projectName: string,
  profile: ProjectRadarProfile,
  items: readonly CoreRadarItem[],
  knownRepos: ReadonlySet<string>,
  lang: string = DEFAULT_RADAR_LANG,
): { picks: ProjectRadarPick[]; rejected: string[] } {
  const terms = [...profile.topics.map((t) => t.term), ...profile.keywords];
  const needed = Math.min(2, terms.length);
  const scored: Array<{ item: ProjectRadarPick; hits: number }> = [];
  const rejected: string[] = [];
  for (const item of items) {
    const repo = item.repoFullName.toLowerCase();
    if (knownRepos.has(repo)) continue;
    const text = [item.repoFullName, item.description, ...(item.topics ?? [])].join(' ').toLowerCase();
    const matched = terms.filter((term) => mentions(text, term));
    const hit = profile.topics.filter((t) => matched.includes(t.term));
    if (
      !isRadarItemAllowed(item)
      || profile.avoid.some((a) => mentions(text, a.toLowerCase()))
      || matched.length < needed
      || hit.length === 0 // side keywords alone don't make a repo relevant
    ) {
      rejected.push(repo);
      continue;
    }
    const sections = [...new Set(hit.filter((t) => t.section).map((t) => `"${t.section}"`))].join(', ');
    scored.push({
      hits: matched.length,
      item: {
        ...item,
        matchedProfiles: matched,
        helps: isVietnamese(lang)
          ? `Có thể giúp ${sections ? `phần ${sections} của ` : ''}${projectName} (khớp: ${matched.join(', ')}).`
          : `May help ${sections ? `${sections} in ` : ''}${projectName} (matches: ${matched.join(', ')}).`,
      },
    });
  }
  const picks = scored
    .sort((a, b) => b.hits - a.hits || b.item.score - a.item.score)
    .slice(0, RADAR_PROJECT_MAX_PICKS)
    .map((s) => s.item);
  return { picks, rejected };
}

/** Owner's radar config contributes only its token variable name and excluded repos. */
function readBaseRadarConfig(configPath: string | undefined): { tokenEnvVar?: string; excludeRepos: string[] } {
  if (!configPath) return { excludeRepos: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    return {
      ...(typeof raw.tokenEnvVar === 'string' ? { tokenEnvVar: raw.tokenEnvVar } : {}),
      excludeRepos: Array.isArray(raw.excludeRepos) ? raw.excludeRepos.filter((r): r is string => typeof r === 'string') : [],
    };
  } catch {
    return { excludeRepos: [] };
  }
}

/** One read-only core scan from a throwaway config holding approved terms only. */
export async function scanWithProfile(input: {
  coreAdapter: CoreCliAdapter;
  profile: ProjectRadarProfile;
  /** Repos with a card plus those this project rejected recently. */
  skipRepos: Iterable<string>;
  baseConfigPath?: string;
  dryRun?: boolean;
  lang?: string;
}): Promise<{ items: CoreRadarItem[]; candidatesEvaluated: number; warnings: string[] }> {
  const base = readBaseRadarConfig(input.baseConfigPath);
  const lang = isVietnamese(input.lang ?? DEFAULT_RADAR_LANG) ? 'vi' : 'en';
  const config = {
    schemaVersion: 1,
    source: 'github',
    ...(base.tokenEnvVar ? { tokenEnvVar: base.tokenEnvVar } : {}),
    windowDays: 30,
    minStars: 100,
    maxResults: RADAR_PROJECT_MAX_READMES,
    fetchReadme: true,
    seenTtlDays: 0,
    lang,
    // Excluded before the core picks its top repos, so old cards and rejects don't crowd out new ones.
    excludeRepos: [...new Set([...base.excludeRepos, ...input.skipRepos])].filter((r) => REPO_NAME_RE.test(r)),
    // Rank by fit before the core cuts its top repos. Keywords stay local: only topics are searched.
    rankBy: 'relevance',
    avoidTerms: input.profile.avoid,
    profiles: input.profile.topics.map((t, i) => ({
      id: `t${i + 1}`,
      label: t.term,
      topics: [t.term],
      keywords: input.profile.keywords,
    })),
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-radar-profile-'));
  try {
    const configPath = path.join(dir, 'radar.json');
    fs.writeFileSync(configPath, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 });
    const res = await input.coreAdapter.scanHotRepos({
      configPath,
      limit: RADAR_PROJECT_MAX_READMES,
      lang,
      noState: true,
      includeSeen: true,
      ...(input.dryRun ? { dryRun: true } : {}),
    });
    const warnings = (res.warnings ?? []).map((w) => redactSecrets(String(w)));
    // The core reports rate limits as warnings with an empty result; that is a failed scan.
    if (res.items.length === 0 && warnings.some((w) => /rate limit|search failed|returned HTTP/i.test(w))) {
      throw new Error(warnings[0]);
    }
    return { items: res.items, candidatesEvaluated: res.candidatesEvaluated ?? 0, warnings };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
