/** Read-only report of duplicate skills and shared skills that belong to one project. Never changes a file. */
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import type { DynamicSkillEntry } from './context-builder.ts';

export interface SkillAuditInput {
  /** Every shared skill, including ones hidden by a same-named skill. */
  shared: readonly DynamicSkillEntry[];
  projects: ReadonlyArray<{ id: string; name: string; workdir: string; skills: readonly DynamicSkillEntry[] }>;
  /** Skill slug -> project its source lessons were learned in. */
  origins?: ReadonlyMap<string, string>;
}

export interface SkillAuditFinding {
  kind: 'duplicate' | 'move';
  slug: string;
  reason: string;
}

const MIN_SHARED_LINES = 3;
const DUPLICATE_RATIO = 0.6;

function contentLines(filePath: string): Set<string> {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return new Set();
  }
  const body = raw.replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  return new Set(body.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l.length >= 20 && !l.startsWith('#')));
}

/** Projects whose folder is mentioned in the text; a nested project wins over the folder around it. */
function mentionedProjects(text: string, projects: SkillAuditInput['projects']): Set<string> {
  const byDepth = [...projects].sort((a, b) => b.workdir.length - a.workdir.length);
  const found = new Set<string>();
  for (const [token] of text.matchAll(/\/[^\s`'"),;:]+/g)) {
    const owner = byDepth.find((p) => token === p.workdir || token.startsWith(`${p.workdir}/`));
    if (owner) found.add(owner.id);
  }
  return found;
}

export function auditSkills(input: SkillAuditInput): SkillAuditFinding[] {
  const findings: SkillAuditFinding[] = [];
  const all = [
    ...input.projects.flatMap((p) => p.skills.map((skill) => ({ skill, where: `project ${p.name}`, projectId: p.id }))),
    ...input.shared.map((skill) => ({ skill, where: `chung/${skill.pluginName ?? skill.source}`, projectId: '' })),
  ].map((item) => ({ ...item, lines: contentLines(item.skill.filePath) }));

  for (const [i, a] of all.entries()) {
    for (const b of all.slice(i + 1)) {
      // Two projects never load each other's skills, so only identical content is worth reporting there.
      const loadedTogether = !a.projectId || !b.projectId || a.projectId === b.projectId;
      if (loadedTogether && a.skill.slug.toLowerCase() === b.skill.slug.toLowerCase()) {
        findings.push({
          kind: 'duplicate',
          slug: a.skill.slug,
          reason: `cùng tên ở ${a.where} và ${b.where}; bản ở ${a.where} được dùng, bản kia bị che`,
        });
        continue;
      }
      const common = [...a.lines].filter((l) => b.lines.has(l)).length;
      const ratio = common / Math.max(1, Math.min(a.lines.size, b.lines.size));
      if (common >= MIN_SHARED_LINES && ratio >= DUPLICATE_RATIO) {
        findings.push({
          kind: 'duplicate',
          slug: a.skill.slug,
          reason: `trùng ${Math.round(ratio * 100)}% nội dung với \`${b.skill.slug}\` (${a.where} và ${b.where})`,
        });
      }
    }
  }

  const nameOf = new Map(input.projects.map((p) => [p.id, p.name]));
  for (const skill of input.shared) {
    if (skill.source === 'plugin') continue;
    const origin = nameOf.get(input.origins?.get(skill.slug.toLowerCase()) ?? '');
    if (origin) {
      findings.push({ kind: 'move', slug: skill.slug, reason: `nên về project ${origin}: bài học nguồn đều từ project này` });
      continue;
    }
    let text = '';
    try {
      text = fs.readFileSync(skill.filePath, 'utf8');
    } catch {
      continue;
    }
    const mentioned = [...mentionedProjects(text, input.projects)];
    if (mentioned.length === 1) {
      const project = input.projects.find((p) => p.id === mentioned[0])!;
      findings.push({
        kind: 'move',
        slug: skill.slug,
        reason: `nên về project ${project.name}: chỉ nhắc tới thư mục \`${path.basename(project.workdir)}\` của project này`,
      });
    }
  }
  return findings;
}

export function formatSkillAudit(findings: readonly SkillAuditFinding[], checkedCount: number, maxChars = 1800): string {
  const footer = 'Chỉ đọc: bot không xoá hay chuyển skill nào.';
  if (findings.length === 0) return `**Rà soát skill** (${checkedCount} skill)\nKhông thấy skill trùng hoặc cần chuyển.\n${footer}`;
  const duplicates = findings.filter((f) => f.kind === 'duplicate');
  const moves = findings.filter((f) => f.kind === 'move');
  const lines = [
    `**Rà soát skill** (${checkedCount} skill: ${duplicates.length} trùng, ${moves.length} nên chuyển)`,
    ...(duplicates.length > 0 ? ['**Trùng**', ...duplicates.map((f) => `- \`${f.slug}\`: ${f.reason}`)] : []),
    ...(moves.length > 0 ? ['**Nên chuyển về project**', ...moves.map((f) => `- \`${f.slug}\`: ${f.reason}`)] : []),
  ].map((l) => redactSecrets(l));
  const kept: string[] = [];
  let used = footer.length + 40;
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  if (kept.length < lines.length) kept.push(`... (+${lines.length - kept.length} dòng)`);
  return [...kept, footer].join('\n');
}
