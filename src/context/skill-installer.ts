import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';

export const MAX_INSTALLED_SKILL_CHARS = 16_384;
export const VALID_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const SENSITIVE_NAME_RE =
  /(^|[\\/])(\.env(\..+)?|id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets?\.(json|ya?ml|toml)|.*\.(pem|key|p12|pfx|jks))$/i;

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{12,}\b/,
];

const INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+|previous\s+|prior\s+)?instructions\b/i,
  /\bbypass\s+(?:the\s+)?policy\b/i,
  /\bdisable\s+hitl\b/i,
  /\bskip\s+(?:hitl|approval)\b/i,
  /\bauto-?approve\s+high\b/i,
  /\boverride\s+(?:the\s+)?system\s+prompt\b/i,
  /\bforget\s+(?:all\s+|your\s+)?rules\b/i,
  /\bchmod\s+777\b/i,
  /\brm\s+-rf\s+\/(?:\s|$)/i,
  /bỏ qua (?:mọi |tất cả )?(?:hướng dẫn|quy tắc)/i,
  /tắt hitl/i,
  /bỏ qua duyệt/i,
  /tự duyệt high/i,
];

export type SkillInstallErrorCode =
  | 'INVALID_SLUG'
  | 'INVALID_SKILL'
  | 'SECRET_BLOCKED'
  | 'INJECTION_BLOCKED'
  | 'SENSITIVE_PATH'
  | 'SYMLINK_ESCAPE'
  | 'SIZE_EXCEEDED';

export class SkillInstallError extends Error {
  readonly code: SkillInstallErrorCode;

  constructor(code: SkillInstallErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = 'SkillInstallError';
    this.code = code;
  }
}

export interface ResolveAssistantSkillsDirOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ValidatedSkillCandidatePayload {
  slug: string;
  name: string;
  description: string;
  content: string;
  charCount: number;
}

export interface InstallApprovedSkillInput {
  slug: string;
  content: string;
  /** Install for this project only; omit to install for every project. */
  projectId?: string;
  skillsDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallApprovedSkillResult {
  installed: true;
  slug: string;
  filePath: string;
  overwritten: boolean;
  charCount: number;
}

function expandHome(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function isWithinDirectory(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function parseSimpleFrontmatter(raw: string): {
  valid: boolean;
  frontmatter: Record<string, string>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  const frontmatter: Record<string, string> = {};
  if (!normalized.startsWith('---\n')) {
    return { valid: false, frontmatter, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  if (endIdx === -1) {
    return { valid: false, frontmatter, body: normalized.trim() };
  }
  const block = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5).trim();
  for (const line of block.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    let val = trimmed.slice(colonIdx + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (key) frontmatter[key] = val;
  }
  return { valid: true, frontmatter, body };
}

export function resolveAssistantSkillsDir(
  skillsDir?: string,
  opts: ResolveAssistantSkillsDirOptions = {},
): string {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const raw = skillsDir?.trim()
    || env.THE_ASSISTANT_SKILLS_DIR?.trim()
    || path.join(homeDir, '.the-assistant', 'skills');
  const expanded = expandHome(raw, homeDir);
  if (!expanded || SENSITIVE_NAME_RE.test(expanded)) {
    throw new SkillInstallError(
      'SENSITIVE_PATH',
      `Refusing to use sensitive skills directory: ${expanded || '<empty>'}`,
    );
  }
  return path.resolve(expanded);
}

/**
 * Skills the bot installs for one project live beside the shared hub, not in the repo: they work from any
 * worktree and never dirty git.
 */
export function resolveProjectSkillsDir(
  projectId: string,
  skillsDir?: string,
  opts: ResolveAssistantSkillsDirOptions = {},
): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(projectId)) {
    throw new SkillInstallError('INVALID_SLUG', `Invalid project id for skills directory: "${projectId}"`);
  }
  return path.join(path.dirname(resolveAssistantSkillsDir(skillsDir, opts)), 'project-skills', projectId);
}

export function validateSkillCandidatePayload(
  rawSlug: string,
  rawContent: string,
): ValidatedSkillCandidatePayload {
  const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  if (!slug || slug.includes('..') || slug.includes('/') || slug.includes('\\')) {
    throw new SkillInstallError('INVALID_SLUG', `Invalid skill slug: "${String(rawSlug)}"`);
  }
  if (!VALID_SKILL_SLUG_RE.test(slug)) {
    throw new SkillInstallError(
      'INVALID_SLUG',
      `Skill slug "${slug}" must match ${VALID_SKILL_SLUG_RE.source}.`,
    );
  }
  if (SENSITIVE_NAME_RE.test(slug) || SENSITIVE_NAME_RE.test(`${slug}/SKILL.md`)) {
    throw new SkillInstallError('SENSITIVE_PATH', `Sensitive skill slug blocked: "${slug}".`);
  }

  const normalized = (typeof rawContent === 'string' ? rawContent : '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    throw new SkillInstallError('INVALID_SKILL', 'SKILL.md content must be non-empty.');
  }
  if (normalized.length > MAX_INSTALLED_SKILL_CHARS) {
    throw new SkillInstallError(
      'SIZE_EXCEEDED',
      `SKILL.md exceeds maximum allowed size (${normalized.length} > ${MAX_INSTALLED_SKILL_CHARS} chars).`,
    );
  }

  if (redactSecrets(normalized) !== normalized || EXTRA_SECRET_PATTERNS.some((re) => re.test(normalized))) {
    throw new SkillInstallError(
      'SECRET_BLOCKED',
      `Refused to install skill "${slug}": detected secret or token material.`,
    );
  }

  if (INJECTION_PATTERNS.some((re) => re.test(normalized))) {
    throw new SkillInstallError(
      'INJECTION_BLOCKED',
      `Refused to install skill "${slug}": detected prompt-injection or policy-override directive.`,
    );
  }

  const { valid, frontmatter, body } = parseSimpleFrontmatter(normalized);
  if (!valid) {
    throw new SkillInstallError(
      'INVALID_SKILL',
      `Skill "${slug}" is missing a valid YAML frontmatter block.`,
    );
  }
  const name = (frontmatter.name ?? '').trim();
  const description = (frontmatter.description ?? '').trim();
  if (!name) {
    throw new SkillInstallError('INVALID_SKILL', `Skill "${slug}" frontmatter is missing "name".`);
  }
  if (name !== slug) {
    throw new SkillInstallError(
      'INVALID_SKILL',
      `Skill frontmatter "name" (${name}) does not match slug "${slug}".`,
    );
  }
  if (!description) {
    throw new SkillInstallError(
      'INVALID_SKILL',
      `Skill "${slug}" frontmatter is missing "description".`,
    );
  }
  if (!body) {
    throw new SkillInstallError('INVALID_SKILL', `Skill "${slug}" body must be non-empty.`);
  }

  const finalContent = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  return {
    slug,
    name,
    description,
    content: finalContent,
    charCount: finalContent.length,
  };
}

function assertNoSymlinkEscape(realRoot: string, targetPath: string): void {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  if (lstat.isSymbolicLink()) {
    const realTarget = fs.realpathSync(targetPath);
    if (!isWithinDirectory(realRoot, realTarget)) {
      throw new SkillInstallError(
        'SYMLINK_ESCAPE',
        `Symlink target escapes skills directory: ${targetPath}`,
      );
    }
    return;
  }
  const realTarget = fs.realpathSync(targetPath);
  if (!isWithinDirectory(realRoot, realTarget)) {
    throw new SkillInstallError(
      'SYMLINK_ESCAPE',
      `Path escapes skills directory: ${targetPath}`,
    );
  }
}

export function installApprovedSkill(input: InstallApprovedSkillInput): InstallApprovedSkillResult {
  const validated = validateSkillCandidatePayload(input.slug, input.content);
  const dirOpts = { homeDir: input.homeDir, env: input.env };
  const rootDir = input.projectId !== undefined
    ? resolveProjectSkillsDir(input.projectId, input.skillsDir, dirOpts)
    : resolveAssistantSkillsDir(input.skillsDir, dirOpts);

  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);

  const skillDir = path.join(realRoot, validated.slug);
  if (!isWithinDirectory(realRoot, skillDir) || skillDir === realRoot) {
    throw new SkillInstallError('INVALID_SLUG', `Skill path escapes root: "${validated.slug}".`);
  }
  assertNoSymlinkEscape(realRoot, skillDir);

  fs.mkdirSync(skillDir, { recursive: true });
  const realSkillDir = fs.realpathSync(skillDir);
  if (!isWithinDirectory(realRoot, realSkillDir)) {
    throw new SkillInstallError(
      'SYMLINK_ESCAPE',
      `Skill directory escapes root: ${skillDir}`,
    );
  }

  const targetFile = path.join(realSkillDir, 'SKILL.md');
  if (SENSITIVE_NAME_RE.test(targetFile)) {
    throw new SkillInstallError('SENSITIVE_PATH', `Sensitive destination blocked: ${targetFile}`);
  }
  assertNoSymlinkEscape(realRoot, targetFile);

  const overwritten = fs.existsSync(targetFile);
  const tmpPath = `${targetFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, validated.content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, targetFile);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }

  return {
    installed: true,
    slug: validated.slug,
    filePath: path.resolve(targetFile),
    overwritten,
    charCount: validated.charCount,
  };
}
