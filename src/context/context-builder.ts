import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import { MAX_PERSONAL_MEMORY_CHARS } from './personal-memory.ts';
import { resolveProjectSkillsDir } from './skill-installer.ts';

export interface DynamicSkillEntry {
  slug: string;
  name: string;
  description: string;
  /** `project` = installed by the bot for one project, `repo` = the project's own `skills/` folder; the rest are shared. */
  source: 'project' | 'repo' | 'dynamic' | 'gemini' | 'plugin' | 'extra';
  pluginName?: string;
  filePath: string;
}

export interface DiscoverDynamicSkillsOptions {
  /** Adds this project's own skills. Without it only shared skills are returned. */
  project?: { id: string; workdir: string } | null;
  /** Also return skills hidden by a higher-priority one with the same slug. */
  includeShadowed?: boolean;
  extraRoots?: readonly string[];
  dynamicSkillsDir?: string;
  geminiConfigDir?: string;
  homeDir?: string;
  allowedSkills?: readonly string[];
  disabledSkills?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface LoadSoulDocumentResult {
  path: string;
  content: string;
}

export interface FormatAssistantContextInput {
  soul?: string | null;
  userProfile?: string | null;
  personalMemory?: string | null;
  /** Notes that belong to the task's project only. */
  projectMemory?: string | null;
  /** Lessons earlier tasks saved, already formatted. */
  savedLessons?: string | null;
  skills: readonly DynamicSkillEntry[];
  coreHandoffText?: string | null;
  projectName?: string;
  mode?: string;
  tier?: string;
  maxTotalChars?: number;
}

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const SENSITIVE_NAME_RE = /(^|[\\/])(\.env(\..+)?|id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets?\.(json|ya?ml|toml)|.*\.(pem|key|p12|pfx|jks))$/i;
const MAX_SOUL_CHARS = 3500;
const MAX_USER_PROFILE_SECTION_CHARS = 1400;
const MAX_PERSONAL_MEMORY_SECTION_CHARS = MAX_PERSONAL_MEMORY_CHARS + 50;
const MAX_SAVED_LESSONS_SECTION_CHARS = 1500;
const MAX_SKILL_FILE_BYTES = 128 * 1024;
export const MAX_SKILLS_IN_PROMPT = 40;
export const MAX_SKILLS_SECTION_CHARS = 2800;
const MAX_SKILL_DESC_CHARS = 70;
const MAX_CORE_HANDOFF_CHARS = 1800;
const DISCORD_FILES_RULE =
  'Sending files on Discord: use [[file:/absolute/path]] for any workspace file (.txt, .md, .csv, .json, code). '
  + 'Media, PDF, Office (.doc/.docx/.xls/.xlsx/.ppt/.pptx/.odt/.rtf), .zip and 3D files also auto-send by absolute path. '
  + 'Secrets are refused.';
const DEFAULT_MAX_CONTEXT_CHARS = 7350 + MAX_PERSONAL_MEMORY_SECTION_CHARS;

function expandHome(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function parseSimpleFrontmatter(raw: string): {
  frontmatter: Record<string, string>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  const frontmatter: Record<string, string> = {};
  let body = normalized.trim();

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      const block = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).trim();
      const lines = block.split('\n');
      for (const [idx, line] of lines.entries()) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx === -1) continue;
        const key = trimmed.slice(0, colonIdx).trim();
        let val = trimmed.slice(colonIdx + 1).trim();
        if (
          val.length >= 2 &&
          ((val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'")))
        ) {
          val = val.slice(1, -1);
        } else if (/^[|>][+-]?$/.test(val)) {
          // YAML block text: the value is the indented lines below the key.
          const rest = lines.slice(idx + 1);
          const end = rest.findIndex((l) => l.trim() !== '' && !/^\s/.test(l));
          val = (end === -1 ? rest : rest.slice(0, end)).map((l) => l.trim()).join(' ').trim();
        }
        if (key && !/^\s/.test(line)) frontmatter[key] = val;
      }
    }
  }

  return { frontmatter, body };
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 3)}...`;
}

function safeReadUtf8(filePath: string, maxBytes: number): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function loadSoulDocument(
  soulPath?: string,
  opts: { cwd?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): LoadSoulDocumentResult | null {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const cwd = opts.cwd ?? process.cwd();

  const candidates: string[] = [];
  if (soulPath?.trim()) {
    candidates.push(expandHome(soulPath, homeDir));
  }
  const envPath = env.THE_ASSISTANT_SOUL_PATH?.trim();
  if (envPath) {
    candidates.push(expandHome(envPath, homeDir));
  }
  candidates.push(path.join(homeDir, '.the-assistant', 'SOUL.md'));
  candidates.push(path.join(cwd, 'config', 'SOUL.example.md'));

  for (const candidate of candidates) {
    if (!candidate || SENSITIVE_NAME_RE.test(candidate)) continue;
    const raw = safeReadUtf8(candidate, MAX_SKILL_FILE_BYTES);
    if (raw === null) continue;
    const sanitized = redactSecrets(raw.replace(/\r\n/g, '\n').trim());
    if (!sanitized) continue;
    const content = sanitized.length > MAX_SOUL_CHARS
      ? `${sanitized.slice(0, MAX_SOUL_CHARS - 3)}...`
      : sanitized;
    return {
      path: path.resolve(candidate),
      content,
    };
  }

  return null;
}

function readDisabledPlugins(geminiConfigDir: string): Set<string> {
  const disabled = new Set<string>();
  const configPath = path.join(geminiConfigDir, 'config.json');
  const raw = safeReadUtf8(configPath, 512 * 1024);
  if (!raw) return disabled;
  try {
    const parsed = JSON.parse(raw) as { plugins?: Record<string, { enabled?: unknown }> };
    if (parsed?.plugins && typeof parsed.plugins === 'object') {
      for (const [name, cfg] of Object.entries(parsed.plugins)) {
        if (cfg && typeof cfg === 'object' && cfg.enabled === false) {
          disabled.add(name);
        }
      }
    }
  } catch {
    // Ignore malformed config.json; do not fail discovery.
  }
  return disabled;
}

function scanSkillsRoot(
  rootDir: string,
  source: DynamicSkillEntry['source'],
  seen: Set<string> | null,
  out: DynamicSkillEntry[],
  pluginName?: string,
): void {
  if (!rootDir || SENSITIVE_NAME_RE.test(rootDir)) return;
  let entries: fs.Dirent[];
  try {
    const stat = fs.statSync(rootDir);
    if (!stat.isDirectory()) return;
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  const realRoot = (() => {
    try {
      return fs.realpathSync(rootDir);
    } catch {
      return path.resolve(rootDir);
    }
  })();

  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const slug = entry.name;
    if (!VALID_SLUG_RE.test(slug)) continue;
    if (seen?.has(slug.toLowerCase())) continue;

    const skillFile = path.join(rootDir, slug, 'SKILL.md');
    if (SENSITIVE_NAME_RE.test(skillFile)) continue;

    try {
      const realSkill = fs.realpathSync(skillFile);
      const rel = path.relative(realRoot, realSkill);
      // Fail-closed: skip symlinks escaping the skill root directory.
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    } catch {
      continue;
    }

    const raw = safeReadUtf8(skillFile, MAX_SKILL_FILE_BYTES);
    if (raw === null) continue;
    const { frontmatter, body } = parseSimpleFrontmatter(raw);
    const name = redactSecrets((frontmatter.name?.trim() || slug).slice(0, 80));
    const rawDesc = frontmatter.description?.trim()
      || body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'))
      || '';
    const description = redactSecrets(truncateText(rawDesc, 160));

    seen?.add(slug.toLowerCase());
    out.push({
      slug,
      name,
      description,
      source,
      ...(pluginName ? { pluginName } : {}),
      filePath: path.resolve(skillFile),
    });
  }
}

export function isProjectSkill(skill: Pick<DynamicSkillEntry, 'source'>): boolean {
  return skill.source === 'project' || skill.source === 'repo';
}

/** `<project>/skills`, unless it is a symlink leading out of the project. */
function resolveRepoSkillsDir(workdir: string): string | null {
  const dir = path.join(workdir, 'skills');
  try {
    const rel = path.relative(fs.realpathSync(workdir), fs.realpathSync(dir));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? dir : null;
  } catch {
    return null;
  }
}

function readSkillFilterFile(homeDir: string): {
  allowed?: string[];
  disabled?: string[];
} {
  const filterPath = path.join(homeDir, '.the-assistant', 'skills-filter.json');
  const raw = safeReadUtf8(filterPath, 64 * 1024);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { allowed?: unknown; disabled?: unknown };
    const toList = (val: unknown): string[] | undefined =>
      Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : undefined;
    return {
      allowed: toList(parsed?.allowed),
      disabled: toList(parsed?.disabled),
    };
  } catch {
    return {};
  }
}

function parseSlugFilterList(raw: readonly string[] | string | undefined): Set<string> | null {
  if (raw === undefined) return null;
  const items = Array.isArray(raw) ? raw : raw.split(',');
  const set = new Set<string>();
  for (const item of items) {
    const slug = item.trim().toLowerCase();
    if (slug) set.add(slug);
  }
  return set.size > 0 ? set : null;
}

export function discoverDynamicSkills(
  options: DiscoverDynamicSkillsOptions = {},
): DynamicSkillEntry[] {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const dynamicSkillsDir = options.dynamicSkillsDir
    ? expandHome(options.dynamicSkillsDir, homeDir)
    : env.THE_ASSISTANT_SKILLS_DIR?.trim()
      ? expandHome(env.THE_ASSISTANT_SKILLS_DIR.trim(), homeDir)
      : path.join(homeDir, '.the-assistant', 'skills');
  const geminiConfigDir = options.geminiConfigDir
    ? expandHome(options.geminiConfigDir, homeDir)
    : path.join(homeDir, '.gemini', 'config');

  const seen = options.includeShadowed ? null : new Set<string>();
  const skills: DynamicSkillEntry[] = [];

  // 0. The current project's skills win over shared ones: bot-installed first, then the repo's own.
  if (options.project) {
    try {
      const dir = resolveProjectSkillsDir(options.project.id, dynamicSkillsDir, { homeDir, env });
      scanSkillsRoot(dir, 'project', seen, skills);
    } catch {
      // An unusable id or path only means there is nothing installed for this project.
    }
    const repoSkills = resolveRepoSkillsDir(options.project.workdir);
    if (repoSkills) scanSkillsRoot(repoSkills, 'repo', seen, skills);
  }

  // 1. Extra explicit roots
  for (const rawRoot of options.extraRoots ?? []) {
    scanSkillsRoot(expandHome(rawRoot, homeDir), 'extra', seen, skills);
  }

  // 2. Assistant dynamic skills hub (~/.the-assistant/skills)
  scanSkillsRoot(dynamicSkillsDir, 'dynamic', seen, skills);

  // 3. Global Gemini/Antigravity skills (~/.gemini/config/skills)
  scanSkillsRoot(path.join(geminiConfigDir, 'skills'), 'gemini', seen, skills);

  // 4. Enabled plugin skills (~/.gemini/config/plugins/<plugin>/skills)
  const pluginsDir = path.join(geminiConfigDir, 'plugins');
  const disabledPlugins = readDisabledPlugins(geminiConfigDir);
  let pluginEntries: fs.Dirent[] = [];
  try {
    pluginEntries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    pluginEntries = [];
  }
  const sortedPlugins = [...pluginEntries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sortedPlugins) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (disabledPlugins.has(entry.name)) continue;
    const pluginSkillsDir = path.join(pluginsDir, entry.name, 'skills');
    scanSkillsRoot(pluginSkillsDir, 'plugin', seen, skills, entry.name);
  }

  const fileFilter =
    options.disabledSkills === undefined &&
    env.THE_ASSISTANT_DISABLED_SKILLS === undefined &&
    options.allowedSkills === undefined &&
    env.THE_ASSISTANT_ALLOWED_SKILLS === undefined
      ? readSkillFilterFile(homeDir)
      : {};
  const disabledSet = parseSlugFilterList(
    options.disabledSkills ?? env.THE_ASSISTANT_DISABLED_SKILLS ?? fileFilter.disabled,
  );
  const allowedSet = parseSlugFilterList(
    options.allowedSkills ?? env.THE_ASSISTANT_ALLOWED_SKILLS ?? fileFilter.allowed,
  );
  if (!disabledSet && !allowedSet) return skills;
  return skills.filter((skill) => {
    const slugLower = skill.slug.toLowerCase();
    if (disabledSet?.has(slugLower)) return false;
    // Keep newly approved dynamic hub skills and project skills automatically unless explicitly disabled.
    if (allowedSet && skill.source !== 'dynamic' && !isProjectSkill(skill) && !allowedSet.has(slugLower)) return false;
    return true;
  });
}

/** Last resort when the list has no room for a single skill: the total, then as many bare names as fit. */
function formatSkillNames(skills: readonly DynamicSkillEntry[], limit: number): string {
  let text = `### Available Skills Hub: ${skills.length} via /skills`;
  if (text.length > limit) return '';
  for (const { slug } of skills) {
    if (text.length + slug.length + 3 > limit) break;
    text += `\n- ${slug}`;
  }
  return text;
}

/**
 * Skills grouped by folder, so the long path is written once per group instead of on every line.
 * When `maxChars` is short, shared descriptions go first, then all descriptions, then whole skills.
 */
export function formatSkillsSection(
  skills: readonly DynamicSkillEntry[],
  homeDir = os.homedir(),
  maxChars = MAX_SKILLS_SECTION_CHARS,
): string {
  if (skills.length === 0) return '';
  const limit = Math.min(maxChars, MAX_SKILLS_SECTION_CHARS);
  const wanted = Math.min(skills.length, MAX_SKILLS_IN_PROMPT);
  const render = (describe: (skill: DynamicSkillEntry) => boolean): { text: string; shown: number } => {
    const lines = ['### Available Skills Hub', 'Before a matching task, read <folder>/<name>/SKILL.md.'];
    let usedChars = lines.join('\n').length;
    let shown = 0;
    let currentRoot = '';
    const moreLine = (n: number): string => `- ... (+${n} more skills available via /skills)`;
    for (const skill of skills) {
      if (shown >= MAX_SKILLS_IN_PROMPT) break;
      const root = path.dirname(path.dirname(skill.filePath));
      const added: string[] = [];
      if (root !== currentRoot) {
        const label = root.startsWith(`${homeDir}${path.sep}`) ? `~${root.slice(homeDir.length)}` : root;
        added.push(`${isProjectSkill(skill) ? 'This project' : 'Shared'} (${label}):`);
      }
      const desc = skill.description && describe(skill)
        ? `: ${truncateText(skill.description, MAX_SKILL_DESC_CHARS)}`
        : '';
      added.push(`- ${skill.slug}${desc}`);
      const cost = added.join('\n').length + 1;
      const left = skills.length - shown - 1;
      if (usedChars + cost + (left > 0 ? moreLine(left).length + 1 : 0) > limit) break;
      lines.push(...added);
      usedChars += cost;
      currentRoot = root;
      shown++;
    }
    const remaining = skills.length - shown;
    if (remaining > 0) lines.push(moreLine(remaining));
    const text = lines.join('\n');
    return { text: text.length <= limit ? text : '', shown };
  };

  let best = render(() => true);
  for (const describe of [isProjectSkill, () => false]) {
    if (best.shown >= wanted) break;
    const next = render(describe);
    if (next.shown > best.shown) best = next;
  }
  return best.shown > 0 ? best.text : formatSkillNames(skills, limit);
}

export function formatAssistantContextBlock(input: FormatAssistantContextInput): string {
  let maxTotal = input.maxTotalChars ?? DEFAULT_MAX_CONTEXT_CHARS;
  const sections: string[] = [];

  if (input.projectName || input.mode || input.tier) {
    const meta: string[] = [];
    if (input.projectName) meta.push(`Project: ${redactSecrets(input.projectName)}`);
    if (input.mode) meta.push(`Mode: ${input.mode}`);
    if (input.tier) meta.push(`Tier: ${input.tier}`);
    sections.push(`Active Workspace Context: ${meta.join(' | ')}`, DISCORD_FILES_RULE);
  }

  if (input.soul?.trim()) {
    sections.push('### SOUL', redactSecrets(input.soul.trim()));
  }

  if (input.userProfile?.trim()) {
    const safeUserProfile = redactSecrets(input.userProfile.trim());
    const clippedProfile = safeUserProfile.length > MAX_USER_PROFILE_SECTION_CHARS
      ? `${safeUserProfile.slice(0, MAX_USER_PROFILE_SECTION_CHARS - 3)}...`
      : safeUserProfile;
    sections.push('### USER PROFILE', clippedProfile);
  }

  if (input.personalMemory?.trim()) {
    const safeMemory = redactSecrets(input.personalMemory.trim());
    const clippedMemory = safeMemory.length > MAX_PERSONAL_MEMORY_SECTION_CHARS
      ? `${safeMemory.slice(0, MAX_PERSONAL_MEMORY_SECTION_CHARS - 3)}...`
      : safeMemory;
    sections.push('### Personal Memory (MEMORY.md)', clippedMemory);
  }

  // Project sections bring their own room, so they never push out skills or core context.
  const addProjectSection = (title: string, raw: string | null | undefined, max: number): void => {
    const safe = redactSecrets(raw?.trim() ?? '');
    if (!safe) return;
    const body = safe.length > max ? `${safe.slice(0, max - 3)}...` : safe;
    sections.push(title, body);
    if (input.maxTotalChars === undefined) maxTotal += title.length + body.length + 4;
  };
  addProjectSection('### Project Memory (this project only; [rule] notes always apply; if notes conflict, the newer date wins; the code itself wins over both)', input.projectMemory, MAX_PERSONAL_MEMORY_SECTION_CHARS);
  addProjectSection('### Lessons saved by earlier tasks', input.savedLessons, MAX_SAVED_LESSONS_SECTION_CHARS);

  // Skills are listed here but sized last, so they only use what the other sections leave free.
  const skillsIndex = sections.length;

  if (input.coreHandoffText?.trim()) {
    const safeHandoff = redactSecrets(input.coreHandoffText.trim());
    const clipped = safeHandoff.length > MAX_CORE_HANDOFF_CHARS
      ? `${safeHandoff.slice(0, MAX_CORE_HANDOFF_CHARS - 3)}...`
      : safeHandoff;
    sections.push('### Memory & Verified Lessons (the-core)', clipped);
  }

  const room = maxTotal - sections.join('\n\n').length - 2;
  const skillsSection = formatSkillsSection(input.skills, os.homedir(), room);
  if (skillsSection) sections.splice(skillsIndex, 0, skillsSection);

  const combined = sections.join('\n\n').trim();
  if (!combined) return '';
  if (combined.length <= maxTotal) return combined;
  return `${combined.slice(0, Math.max(1, maxTotal - 3))}...`;
}
