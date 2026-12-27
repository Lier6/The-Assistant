import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import type { DynamicSkillEntry } from './context-builder.ts';
import { validateSkillCandidatePayload } from './skill-installer.ts';

export const HUB_MAX_SKILLS = 40;
export const HUB_MAX_CHARS = 2800;

export type SkillRecommendation =
  | 'install_full'
  | 'install_partial'
  | 'merge_project'
  | 'reject';

export const SKILL_RECOMMENDATION_LABELS_VI: Record<SkillRecommendation, string> = {
  install_full: 'Cài toàn bộ',
  install_partial: 'Chỉ lấy 1 phần',
  merge_project: 'Gộp ý tưởng vào project',
  reject: 'Bỏ qua',
};

export const SKILL_RECOMMENDATION_BUTTON_LABELS_VI: Record<SkillRecommendation, string> = {
  install_full: 'Cài toàn bộ',
  install_partial: 'Cài 1 phần',
  merge_project: 'Gộp project',
  reject: 'Bỏ qua',
};

export interface SkillImpactSignalsInput {
  charCount?: number;
  hardcodedPaths?: readonly string[];
  hostOrPortRefs?: readonly string[];
  projectSpecificScore?: number;
  warnings?: readonly string[];
}

export interface BoundProjectSummary {
  id: string;
  name: string;
  workdir: string;
  discordChannelId?: string;
}

export interface StaticSkillImpactReport {
  recommendation: SkillRecommendation;
  recommendationLabelVi: string;
  hubSkillCount: number;
  hubMaxSkills: number;
  hubUsedChars: number;
  hubMaxChars: number;
  estimatedPromptDeltaChars: number;
  overlappingSkills: Array<{ slug: string; reason: string }>;
  matchedProjects: Array<{ id: string; name: string; workdir: string; matchedKeywords: string[] }>;
  hardcodedPaths: string[];
  hostOrPortRefs: string[];
  projectSpecificScore: number;
  riskWarnings: string[];
  summaryVi: string;
}

export interface AiSkillImpactReview {
  reviewedAt: string;
  recommendation: SkillRecommendation;
  recommendationLabelVi: string;
  impactSummaryVi: string;
  reasonVi: string;
  keepPartsVi: string[];
  dropPartsVi: string[];
  targetProject: string | null;
  projectIdeasVi: string[];
  partialSkillMarkdown: string | null;
  partialValidationWarning?: string;
  rawFallback?: boolean;
}

export interface AssessStaticSkillImpactInput {
  slug: string;
  description: string;
  topicTag?: string;
  tags?: readonly string[];
  skillMarkdown: string;
  existingSkills: readonly DynamicSkillEntry[];
  projects: readonly BoundProjectSummary[];
  coreImpactSignals?: SkillImpactSignalsInput;
}

const SENSITIVE_NAME_RE =
  /(^|[\\/])(\.env(\..+)?|id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets?\.(json|ya?ml|toml)|.*\.(pem|key|p12|pfx|jks))$/i;

const HARDCODED_PATH_RE =
  /(?:[A-Za-z]:\\[^\s`'"),;]+|\/(?:home|Users|srv|opt|var|mnt)\/[^\s`'"),;]+)/g;

const HOST_PORT_ROUTE_PATTERNS: readonly RegExp[] = [
  /\b[a-z0-9-]+\.duckdns\.org\b|\bduckdns\b/gi,
  /\b[a-z0-9-]+\.ngrok(?:-free)?\.(?:app|io)\b|\bngrok\b/gi,
  /\blocalhost:\d{2,5}\b/gi,
  /\bport[\s-]+\d{2,5}\b/gi,
  /(?<![A-Za-z0-9]):(?:80|443|3\d{3}|4\d{3}|5\d{3}|8\d{3}|9\d{3})\b/g,
  /--prefix\s+/gi,
  /\/api\/[a-z0-9/_*-]+/gi,
];

const GENERIC_TAGS = new Set<string>([
  'patterns',
  'pattern',
  'testing',
  'schema',
  'local',
  'general',
  'misc',
  'note',
  'fix',
  'bug',
  'perf',
  'security',
  'session',
  'cache',
  'trigger',
]);

function truncateCompact(text: string, maxLen: number): string {
  const clean = redactSecrets(text.replace(/\s+/g, ' ').trim());
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 3)}...`;
}

function estimateHubUsage(existingSkills: readonly DynamicSkillEntry[]): number {
  let usedChars = '### Available Skills Hub'.length;
  let shown = 0;
  for (const skill of existingSkills) {
    if (shown >= HUB_MAX_SKILLS) break;
    const desc = skill.description ? `: ${truncateCompact(skill.description, 90)}` : '';
    const line = `- ${skill.slug}${desc} (${skill.filePath})`;
    if (usedChars + line.length + 1 > HUB_MAX_CHARS) break;
    usedChars += line.length + 1;
    shown += 1;
  }
  return usedChars;
}

function extractLocalSpecificitySignals(skillMarkdown: string): {
  hardcodedPaths: string[];
  hostOrPortRefs: string[];
  projectSpecificScore: number;
  hasPrefixFlag: boolean;
} {
  const normalized = skillMarkdown.replace(/\r\n/g, '\n');
  const pathSet = new Set<string>();
  for (const match of normalized.matchAll(HARDCODED_PATH_RE)) {
    const raw = (match[0] ?? '').trim().replace(/[.,;:]+$/, '');
    if (!raw) continue;
    pathSet.add(redactSecrets(raw));
    if (pathSet.size >= 8) break;
  }
  const hardcodedPaths = [...pathSet];

  const refSet = new Set<string>();
  let hasPrefixFlag = false;
  for (const re of HOST_PORT_ROUTE_PATTERNS) {
    re.lastIndex = 0;
    for (const match of normalized.matchAll(re)) {
      const raw = (match[0] ?? '').trim().replace(/[.,;:]+$/, '');
      if (!raw) continue;
      if (/^--prefix\b/i.test(raw)) hasPrefixFlag = true;
      refSet.add(redactSecrets(raw));
      if (refSet.size >= 8) break;
    }
    if (refSet.size >= 8) break;
  }
  const hostOrPortRefs = [...refSet];

  let score = 0;
  if (hardcodedPaths.length > 0) {
    score += Math.min(55, 35 + (hardcodedPaths.length - 1) * 10);
  }
  if (hasPrefixFlag) score += 20;
  const nonPrefixCount = hostOrPortRefs.filter((r) => !/^--prefix\b/i.test(r)).length;
  if (nonPrefixCount > 0) {
    score += Math.min(45, Math.ceil(nonPrefixCount / 2) * 15);
  }
  return {
    hardcodedPaths,
    hostOrPortRefs,
    projectSpecificScore: Math.max(0, Math.min(100, score)),
    hasPrefixFlag,
  };
}

function readProjectKeywords(project: BoundProjectSummary): Set<string> {
  const tokens = new Set<string>();
  const addTextTokens = (text: string): void => {
    for (const raw of text.toLowerCase().split(/[^a-z0-9-]+/)) {
      const t = raw.trim();
      if (t.length >= 2) tokens.add(t);
    }
  };

  addTextTokens(project.name);
  addTextTokens(path.basename(project.workdir));

  const pkgPath = path.join(project.workdir, 'package.json');
  if (SENSITIVE_NAME_RE.test(pkgPath)) return tokens;
  try {
    const realRoot = fs.realpathSync(project.workdir);
    const lstat = fs.lstatSync(pkgPath);
    if (lstat.isSymbolicLink()) return tokens;
    const realPkg = fs.realpathSync(pkgPath);
    const rel = path.relative(realRoot, realPkg);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return tokens;
    const stat = fs.statSync(realPkg);
    if (!stat.isFile() || stat.size > 64 * 1024) return tokens;

    const raw = fs.readFileSync(realPkg, 'utf8');
    const pkg = JSON.parse(raw) as {
      name?: unknown;
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      scripts?: Record<string, unknown>;
    };
    if (typeof pkg.name === 'string') addTextTokens(pkg.name);
    for (const key of Object.keys(pkg.dependencies ?? {})) addTextTokens(key);
    for (const key of Object.keys(pkg.devDependencies ?? {})) addTextTokens(key);
    for (const [k, v] of Object.entries(pkg.scripts ?? {})) {
      addTextTokens(k);
      if (typeof v === 'string') addTextTokens(v.slice(0, 120));
    }
  } catch {
    // Missing or unreadable project workdir/package.json — skip silently.
  }
  return tokens;
}

export function assessStaticSkillImpact(input: AssessStaticSkillImpactInput): StaticSkillImpactReport {
  const slugLower = input.slug.trim().toLowerCase();
  const topicLower = (input.topicTag ?? '').trim().toLowerCase();
  const candidateTags = [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))];
  const specificKeywords = new Set<string>();
  if (topicLower && !GENERIC_TAGS.has(topicLower)) specificKeywords.add(topicLower);
  for (const tag of candidateTags) {
    if (!GENERIC_TAGS.has(tag) && tag.length >= 2) specificKeywords.add(tag);
  }
  for (const part of slugLower.split('-')) {
    if (part.length >= 3 && !GENERIC_TAGS.has(part)) specificKeywords.add(part);
  }

  const hubSkillCount = input.existingSkills.length;
  const hubUsedChars = estimateHubUsage(input.existingSkills);
  const sampleDesc = input.description ? `: ${truncateCompact(input.description, 90)}` : '';
  const estimatedPromptDeltaChars = `- ${input.slug}${sampleDesc} (~/.the-assistant/skills/${input.slug}/SKILL.md)`.length + 1;

  // Check overlapping skills in Dynamic Skills Hub
  const overlappingSkills: Array<{ slug: string; reason: string }> = [];
  let exactSlugOverlap = false;
  for (const skill of input.existingSkills) {
    const existingSlug = skill.slug.toLowerCase();
    if (existingSlug === slugLower) {
      exactSlugOverlap = true;
      overlappingSkills.push({
        slug: skill.slug,
        reason: `Trùng tên trực tiếp (nguồn: ${skill.pluginName ? `plugin:${skill.pluginName}` : skill.source})`,
      });
      continue;
    }
    const existingHaystack = `${existingSlug} ${skill.description}`.toLowerCase();
    const shared = [...specificKeywords].filter((kw) => kw.length >= 3 && existingHaystack.includes(kw));
    if (topicLower && topicLower.length >= 3 && existingSlug.includes(topicLower)) {
      overlappingSkills.push({
        slug: skill.slug,
        reason: `Gần chủ đề "${topicLower}"`,
      });
    } else if (shared.length >= 2) {
      overlappingSkills.push({
        slug: skill.slug,
        reason: `Chung từ khóa: ${shared.slice(0, 3).join(', ')}`,
      });
    }
    if (overlappingSkills.length >= 5) break;
  }

  // Match bound projects safely
  const matchedProjects: StaticSkillImpactReport['matchedProjects'] = [];
  for (const project of input.projects) {
    const projectTokens = readProjectKeywords(project);
    const matchedKeywords = [...specificKeywords].filter((kw) => {
      if (projectTokens.has(kw)) return true;
      for (const tok of projectTokens) {
        if (kw.length >= 4 && tok.includes(kw)) return true;
      }
      return false;
    });
    if (matchedKeywords.length > 0) {
      matchedProjects.push({
        id: project.id,
        name: redactSecrets(project.name),
        workdir: redactSecrets(project.workdir),
        matchedKeywords: matchedKeywords.slice(0, 5),
      });
    }
  }

  // Merge core impactSignals with local fallback scan
  const localSignals = extractLocalSpecificitySignals(input.skillMarkdown);
  const pathSet = new Set<string>([
    ...(input.coreImpactSignals?.hardcodedPaths ?? []).map((p) => redactSecrets(p)),
    ...localSignals.hardcodedPaths,
  ]);
  const refSet = new Set<string>([
    ...(input.coreImpactSignals?.hostOrPortRefs ?? []).map((r) => redactSecrets(r)),
    ...localSignals.hostOrPortRefs,
  ]);
  const hardcodedPaths = [...pathSet].slice(0, 8);
  const hostOrPortRefs = [...refSet].slice(0, 8);
  const projectSpecificScore = Math.max(
    localSignals.projectSpecificScore,
    Math.min(100, Math.max(0, Math.round(input.coreImpactSignals?.projectSpecificScore ?? 0))),
  );

  const warningSet = new Set<string>();
  for (const w of input.coreImpactSignals?.warnings ?? []) {
    if (w.trim()) warningSet.add(redactSecrets(w.trim()));
  }
  if (hardcodedPaths.length > 0 && ![...warningSet].some((w) => w.includes('đường dẫn cứng'))) {
    warningSet.add(
      `Chứa đường dẫn cứng của dự án cũ (${hardcodedPaths.length} vị trí) — nên lọc bỏ trước khi cài toàn cục.`,
    );
  }
  if (hostOrPortRefs.length > 0 && ![...warningSet].some((w) => w.includes('domain/port/route'))) {
    warningSet.add(
      `Chứa tham chiếu domain/port/route đặc thù (${hostOrPortRefs.slice(0, 4).join(', ')}) — dễ áp đặt nhầm sang dự án khác.`,
    );
  }
  if (exactSlugOverlap) {
    warningSet.add(`Skill "${input.slug}" đã tồn tại trong Skills Hub — cài toàn bộ sẽ ghi đè/trùng vai trò.`);
  }
  if (hubSkillCount >= HUB_MAX_SKILLS - 2 || hubUsedChars + estimatedPromptDeltaChars > HUB_MAX_CHARS - 100) {
    warningSet.add(
      `Ngân sách Skills Hub gần đầy (${hubSkillCount}/${HUB_MAX_SKILLS} skills, ~${hubUsedChars}/${HUB_MAX_CHARS} ký tự) — cân nhắc gộp ý tưởng vào project thay vì cài toàn cục.`,
    );
  }
  if (matchedProjects.length === 0 && input.projects.length > 0 && projectSpecificScore >= 35) {
    warningSet.add(
      'Chưa thấy project đang bind nào khớp stack — cài toàn cục sẽ tốn ngữ cảnh cho các project không liên quan.',
    );
  }
  const riskWarnings = [...warningSet].slice(0, 6);

  let recommendation: SkillRecommendation = 'install_full';
  if (projectSpecificScore >= 50 && matchedProjects.length > 0) {
    recommendation = 'merge_project';
  } else if (projectSpecificScore >= 35 || hardcodedPaths.length > 0 || exactSlugOverlap) {
    recommendation = 'install_partial';
  } else if (hubSkillCount >= HUB_MAX_SKILLS - 2 || hubUsedChars + estimatedPromptDeltaChars > HUB_MAX_CHARS - 100) {
    recommendation = matchedProjects.length > 0 ? 'merge_project' : 'install_partial';
  }

  const recommendationLabelVi = SKILL_RECOMMENDATION_LABELS_VI[recommendation];
  const summaryParts = [
    `Skills Hub: ${hubSkillCount}/${HUB_MAX_SKILLS} (~${hubUsedChars}/${HUB_MAX_CHARS} ký tự, +~${estimatedPromptDeltaChars} khi cài).`,
  ];
  if (overlappingSkills.length > 0) {
    summaryParts.push(`Gần/trùng: ${overlappingSkills.map((s) => s.slug).slice(0, 3).join(', ')}.`);
  } else {
    summaryParts.push('Không trùng trực tiếp skill đang cài.');
  }
  if (matchedProjects.length > 0) {
    summaryParts.push(`Project khớp: ${matchedProjects.map((p) => p.name).slice(0, 3).join(', ')}.`);
  } else if (input.projects.length > 0) {
    summaryParts.push(`Không có project đang bind nào khớp rõ (${input.projects.length} project).`);
  }
  if (projectSpecificScore > 0) {
    summaryParts.push(`Độ đặc thù repo cũ: ${projectSpecificScore}/100.`);
  }

  return {
    recommendation,
    recommendationLabelVi,
    hubSkillCount,
    hubMaxSkills: HUB_MAX_SKILLS,
    hubUsedChars,
    hubMaxChars: HUB_MAX_CHARS,
    estimatedPromptDeltaChars,
    overlappingSkills,
    matchedProjects,
    hardcodedPaths,
    hostOrPortRefs,
    projectSpecificScore,
    riskWarnings,
    summaryVi: redactSecrets(summaryParts.join(' ')),
  };
}

export function buildSkillImpactReviewPrompt(input: {
  slug: string;
  description: string;
  tags: readonly string[];
  sourceLessonIds: readonly string[];
  skillMarkdown: string;
  staticImpact: StaticSkillImpactReport;
  projects: readonly BoundProjectSummary[];
}): string {
  const overlapText = input.staticImpact.overlappingSkills.length > 0
    ? input.staticImpact.overlappingSkills.map((o) => `- ${o.slug}: ${o.reason}`).join('\n')
    : '- Không có';
  const projectListText = input.projects.length > 0
    ? input.projects.map((p) => `- ${p.name} (workdir: ${p.workdir})`).join('\n')
    : '- Chưa có project nào được bind.';
  const warningText = input.staticImpact.riskWarnings.length > 0
    ? input.staticImpact.riskWarnings.map((w) => `- ${w}`).join('\n')
    : '- Không có cảnh báo tĩnh.';

  return redactSecrets([
    'Bạn là kỹ sư thẩm định skill cho hệ thống Antigravity.',
    'NHIỆM VỤ: Chỉ đọc và phân tích (KHÔNG sửa bất kỳ file nào). Đánh giá xem có nên cài đề xuất skill dưới đây vào Dynamic Skills Hub toàn cục (~/.the-assistant/skills/) hay không, ảnh hưởng thế nào đến các project khác, và trả về kết quả 100% bằng TIẾNG VIỆT (giữ nguyên thuật ngữ kỹ thuật như Fastify, SQLite, D1, Worker, YAML frontmatter).',
    '',
    `## Đề xuất skill: \`${input.slug}\``,
    `- Mô tả: ${input.description}`,
    `- Tags: ${input.tags.join(', ') || 'không có'}`,
    `- Bài học nguồn: ${input.sourceLessonIds.join(', ') || 'không có'}`,
    '',
    '## Kiểm tra tĩnh hiện tại (0 quota)',
    `- Skills Hub: ${input.staticImpact.hubSkillCount}/${input.staticImpact.hubMaxSkills} skills (~${input.staticImpact.hubUsedChars}/${input.staticImpact.hubMaxChars} ký tự; thêm skill này tốn ~${input.staticImpact.estimatedPromptDeltaChars} ký tự ở MỌI project).`,
    `- Độ đặc thù repo cũ: ${input.staticImpact.projectSpecificScore}/100`,
    '- Skill gần/trùng:',
    overlapText,
    '- Cảnh báo tĩnh:',
    warningText,
    '- Danh sách project đang bind:',
    projectListText,
    '',
    '## Nội dung SKILL.md gốc đề xuất',
    '```md',
    input.skillMarkdown.slice(0, 6000),
    '```',
    '',
    '## Định dạng trả lời BẮT BUỘC',
    'Chỉ trả về DUY NHẤT 1 khối JSON đặt trong ```json ... ``` với các khóa sau:',
    '{',
    '  "recommendation": "install_full | install_partial | merge_project | reject",',
    '  "impactSummaryVi": "Tóm tắt ngắn (1-2 câu) về tác động tới Skills Hub và các project khác",',
    '  "reasonVi": "Lý do chọn khuyến nghị trên (1-2 câu)",',
    '  "keepPartsVi": ["Tối đa 4 ý tổng quát đáng giữ lại"],',
    '  "dropPartsVi": ["Tối đa 4 chi tiết đặc thù repo cũ nên bỏ khỏi global skill"],',
    '  "targetProject": "Tên project phù hợp nhất nếu nên gộp ý tưởng, hoặc null",',
    '  "projectIdeasVi": ["Tối đa 4 ý tưởng/hành động cụ thể để áp dụng vào project"],',
    '  "partialSkillMarkdown": "Bản SKILL.md rút gọn tiếng Việt sạch (ĐÃ bỏ đường dẫn cứng, domain/port/route riêng repo cũ), phải có frontmatter name đúng slug và description ngắn, các mục ## Khi nào dùng, ## Quy tắc & Mẫu cốt lõi, ## Checklist kiểm chứng; hoặc null nếu recommendation là reject"',
    '}',
  ].join('\n'));
}

function normalizeRecommendation(
  raw: unknown,
  fallback: SkillRecommendation,
): SkillRecommendation {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'install_full' || s === 'install_partial' || s === 'merge_project' || s === 'reject') {
    return s;
  }
  return fallback;
}

function toStringList(raw: unknown, maxItems = 5, maxItemLen = 220): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, maxItems)
    .map((item) => truncateCompact(item, maxItemLen));
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const fenced = rawText.match(/```json\s*([\s\S]*?)```/i) ?? rawText.match(/```\s*([\s\S]*?)```/);
  const candidates: string[] = [];
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = rawText.indexOf('{');
  const lastBrace = rawText.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(rawText.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next extraction candidate.
    }
  }
  return null;
}

export function parseSkillImpactReviewOutput(
  rawText: string,
  slug: string,
  fallbackRecommendation: SkillRecommendation,
): AiSkillImpactReview {
  const reviewedAt = new Date().toISOString();
  const parsed = extractJsonObject(rawText);

  if (!parsed) {
    return {
      reviewedAt,
      recommendation: fallbackRecommendation,
      recommendationLabelVi: SKILL_RECOMMENDATION_LABELS_VI[fallbackRecommendation],
      impactSummaryVi: truncateCompact(rawText || 'Không nhận được nội dung thẩm định.', 600),
      reasonVi: 'Phản hồi của Antigravity không đúng khung JSON — hiển thị tóm tắt thô tiếng Việt.',
      keepPartsVi: [],
      dropPartsVi: [],
      targetProject: null,
      projectIdeasVi: [],
      partialSkillMarkdown: null,
      rawFallback: true,
    };
  }

  const recommendation = normalizeRecommendation(parsed.recommendation, fallbackRecommendation);
  const impactSummaryVi = typeof parsed.impactSummaryVi === 'string' && parsed.impactSummaryVi.trim()
    ? truncateCompact(parsed.impactSummaryVi, 420)
    : 'Đã hoàn tất đánh giá ảnh hưởng.';
  const reasonVi = typeof parsed.reasonVi === 'string' && parsed.reasonVi.trim()
    ? truncateCompact(parsed.reasonVi, 360)
    : SKILL_RECOMMENDATION_LABELS_VI[recommendation];
  const keepPartsVi = toStringList(parsed.keepPartsVi, 4, 180);
  const dropPartsVi = toStringList(parsed.dropPartsVi, 4, 180);
  const targetProject = typeof parsed.targetProject === 'string' && parsed.targetProject.trim()
    ? redactSecrets(parsed.targetProject.trim().slice(0, 100))
    : null;
  const projectIdeasVi = toStringList(parsed.projectIdeasVi, 4, 200);

  let partialSkillMarkdown: string | null = null;
  let partialValidationWarning: string | undefined;
  if (typeof parsed.partialSkillMarkdown === 'string' && parsed.partialSkillMarkdown.trim()) {
    const candidateMd = parsed.partialSkillMarkdown.replace(/\r\n/g, '\n').trim();
    try {
      const validated = validateSkillCandidatePayload(slug, candidateMd);
      partialSkillMarkdown = validated.content;
    } catch (err) {
      partialSkillMarkdown = null;
      const msg = err instanceof Error ? err.message : String(err);
      partialValidationWarning = redactSecrets(`Bản rút gọn AI chưa đạt kiểm tra an toàn: ${msg}`);
    }
  }

  return {
    reviewedAt,
    recommendation,
    recommendationLabelVi: SKILL_RECOMMENDATION_LABELS_VI[recommendation],
    impactSummaryVi,
    reasonVi,
    keepPartsVi,
    dropPartsVi,
    targetProject,
    projectIdeasVi,
    partialSkillMarkdown,
    ...(partialValidationWarning ? { partialValidationWarning } : {}),
  };
}

export function buildProjectMergePlanPrompt(input: {
  slug: string;
  projectName: string;
  skillMarkdown: string;
  aiReview?: AiSkillImpactReview | null;
}): string {
  const ideas = input.aiReview?.projectIdeasVi ?? [];
  const keep = input.aiReview?.keepPartsVi ?? [];
  const drop = input.aiReview?.dropPartsVi ?? [];

  return redactSecrets([
    `Đây là tác vụ lập kế hoạch CHỈ ĐỌC (--mode plan) để gộp ý tưởng từ đề xuất skill \`${input.slug}\` vào project **${input.projectName}**.`,
    'KHÔNG cài global skill và KHÔNG sửa bất kỳ file nào trong bước này. Hãy trả lời 100% bằng TIẾNG VIỆT.',
    'RÀNG BUỘC CÔNG CỤ (HEADLESS): Chỉ dùng `read_file` (hoặc `ls` / `git ls-files` nếu cần liệt kê file). TUYỆT ĐỐI KHÔNG chạy lệnh `Bash` khác (`find`, `grep`, `rg`, `cat`, `node`, ...) trong `--mode plan` headless.',
    '',
    '## Yêu cầu',
    '1. Kiểm tra nhanh cấu trúc/stack hiện tại của project này.',
    '2. Chọn lọc những ý tưởng thực sự phù hợp và có ích cho project; bỏ qua các chi tiết không liên quan hoặc đến từ dự án cũ.',
    '3. Đề xuất kế hoạch tích hợp cụ thể (file nào cần xem/sửa, rủi ro, lệnh test kiểm chứng).',
    ...(ideas.length > 0 ? ['', '## Ý tưởng gợi ý từ thẩm định', ...ideas.map((i) => `- ${i}`)] : []),
    ...(keep.length > 0 ? ['', '## Phần nên giữ', ...keep.map((k) => `- ${k}`)] : []),
    ...(drop.length > 0 ? ['', '## Phần nên bỏ', ...drop.map((d) => `- ${d}`)] : []),
    '',
    '## Tài liệu tham chiếu gốc',
    '```md',
    input.skillMarkdown.slice(0, 4000),
    '```',
  ].join('\n'));
}
