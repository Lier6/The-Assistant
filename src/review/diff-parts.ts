/** Splits a diff that is too long for one reviewer, so that every file is read by one. */

export interface SourceDiff {
  /** The branch or repository the diff belongs to. */
  source: string;
  diff: string;
}

export interface ReviewedFile {
  source: string;
  /** Null when the path cannot be read from the diff. */
  file: string | null;
}

export interface DiffPart {
  diffs: SourceDiff[];
  files: ReviewedFile[];
}

/** Read last, so it is what stays unread when a change is too long even for all parts. */
const LOW_VALUE_RE = /(^|\/)(package-lock\.json|[^/]*\.lock|pnpm-lock\.yaml|go\.sum|dist|build|vendor|__snapshots__)(\/|$)|\.(min\.(js|css)|map|svg|snap|csv)$/;
const HEADER_RE = /^diff --git a\/(.+) b\/\1$/m;

interface Section extends ReviewedFile {
  text: string;
}

/** Cuts a file's diff at line ends; each later piece repeats the header that names the file. */
function cutSection(section: Section, limit: number): Section[] {
  if (section.text.length <= limit) return [section];
  const body = section.text.search(/^@@ /m);
  const header = body > 0 && body < limit / 2 ? section.text.slice(0, body) : '';
  const pieces: Section[] = [];
  let at = header.length;
  while (at < section.text.length) {
    const intro = header + (pieces.length > 0 ? '(the diff of this file continues here)\n' : '');
    const end = at + limit - intro.length;
    const lineEnd = end < section.text.length ? section.text.lastIndexOf('\n', end - 1) + 1 : section.text.length;
    // A single line longer than a part is cut in the middle.
    const next = lineEnd > at ? lineEnd : end;
    pieces.push({ ...section, text: intro + section.text.slice(at, next) });
    at = next;
  }
  return pieces;
}

const sameFile = (a: ReviewedFile, b: ReviewedFile): boolean => a.source === b.source && a.file === b.file;

export function uniqueFiles(files: readonly ReviewedFile[]): ReviewedFile[] {
  return files.filter((f, i) => files.findIndex((other) => sameFile(f, other)) === i);
}

/** Parts of at most `limit` characters that together hold the diffs, and the files that did not fit in `maxParts`. */
export function splitDiffs(
  diffs: readonly SourceDiff[],
  limit: number,
  maxParts: number,
): { parts: DiffPart[]; unread: ReviewedFile[] } {
  const sections: Section[] = diffs.flatMap(({ source, diff }) =>
    diff.split(/^(?=diff --git )/m).map((text) => ({ source, file: HEADER_RE.exec(text)?.[1] ?? null, text })));
  if (diffs.reduce((sum, d) => sum + d.diff.length, 0) <= limit) {
    return { parts: [{ diffs: [...diffs], files: sections.map(({ source, file }) => ({ source, file })) }], unread: [] };
  }
  const isLowValue = (s: Section): boolean => s.file !== null && LOW_VALUE_RE.test(s.file);
  const ordered = [...sections.filter((s) => !isLowValue(s)), ...sections.filter(isLowValue)];

  const groups: Section[][] = [];
  let room = 0;
  for (const piece of ordered.flatMap((s) => cutSection(s, limit))) {
    if (groups.length === 0 || piece.text.length > room) {
      groups.push([]);
      room = limit;
    }
    groups.at(-1)!.push(piece);
    room -= piece.text.length;
  }
  const parts = groups.slice(0, maxParts).map((group): DiffPart => {
    const bySource = new Map<string, string>();
    for (const s of group) bySource.set(s.source, (bySource.get(s.source) ?? '') + s.text);
    return {
      diffs: [...bySource].map(([source, diff]) => ({ source, diff })),
      files: uniqueFiles(group.map(({ source, file }) => ({ source, file }))),
    };
  });
  return { parts, unread: uniqueFiles(groups.slice(maxParts).flat().map(({ source, file }) => ({ source, file }))) };
}
