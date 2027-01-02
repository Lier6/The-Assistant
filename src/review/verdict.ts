import type { WorkerHandoff } from '../adapters/types.ts';

export interface ReviewVerdict {
  /** Undefined when the reviewer gave no usable verdict. */
  verdict: 'PASS' | 'FAIL' | undefined;
  /** Where it came from: the JSON field, the text of the review, or its blocking findings. */
  source: 'json' | 'text' | 'findings' | 'missing';
  blocking: number;
  /** The reviewer said PASS but listed a blocking finding. */
  overruled: boolean;
}

/** List marks, emoji and Markdown a line may start with. */
const LINE_START = '^[^\\p{L}\\p{N}\\n]*';
const VERDICT_RE = new RegExp(`${LINE_START}(?:VERDICT|KẾT LUẬN)[\\s*_\`:=–—-]*(PASS|FAIL)`, 'imu');
const FINDING_START = new RegExp(`${LINE_START}\\[(Chặn|Hiếm|Góp ý)\\]`, 'imu');
const NO_FINDING = /^[^\p{L}\p{N}\n]*không có(?: lỗi)?(?: chặn)?(?: nào)?[^\p{L}\p{N}]*$/iu;
const NOT_WORTH_FIXING = /Đáng sửa[\s*_`:]*không/iu;

export interface ReviewFinding {
  kind: 'chặn' | 'hiếm' | 'góp ý';
  text: string;
  /** A [Chặn] that can block: not an empty "[Chặn] Không có", nor one marked as not worth fixing. */
  blocks: boolean;
}

export function readFindings(review: string): ReviewFinding[] {
  const findings: string[] = [];
  for (const line of review.normalize('NFC').split('\n')) {
    if (FINDING_START.test(line)) findings.push(line);
    else if (findings.length > 0) findings[findings.length - 1] += `\n${line}`;
  }
  return findings.flatMap((text) => {
    const [mark, name] = FINDING_START.exec(text)!;
    const kind = name!.toLowerCase() as ReviewFinding['kind'];
    if (NO_FINDING.test(text.slice(mark.length).split('\n')[0]!)) return [];
    return [{ kind, text: text.trimEnd(), blocks: kind === 'chặn' && !NOT_WORTH_FIXING.test(text) }];
  });
}

/** Reads the verdict of a review; without one the "review, fix" rounds cannot be counted and never end. */
export function readVerdict(handoff: Pick<WorkerHandoff, 'verdict'>, reviewText: string): ReviewVerdict {
  const review = reviewText.normalize('NFC');
  const blocking = readFindings(review).filter((f) => f.blocks).length;
  const written = VERDICT_RE.exec(review)?.[1]?.toUpperCase() as 'PASS' | 'FAIL' | undefined;
  const given = handoff.verdict ?? written;
  if (given === 'FAIL' || (given === 'PASS' && blocking === 0)) {
    return { verdict: given, source: handoff.verdict ? 'json' : 'text', blocking, overruled: false };
  }
  if (blocking > 0) return { verdict: 'FAIL', source: 'findings', blocking, overruled: given === 'PASS' };
  return { verdict: undefined, source: 'missing', blocking, overruled: false };
}

export interface PartReview {
  review: string;
  verdict: ReviewVerdict;
}

/** One review out of those of the parts of a change: most serious findings first. */
export function mergeReviews(parts: readonly PartReview[]): PartReview {
  const verdicts = parts.map((p) => p.verdict);
  const verdict = verdicts.some((v) => v.verdict === 'FAIL')
    ? 'FAIL'
    : verdicts.every((v) => v.verdict === 'PASS') ? 'PASS' : undefined;
  const findings = parts.flatMap((p) => readFindings(p.review));
  // A review that found something but marked nothing is kept as it was written.
  const loose = parts
    .filter((p) => p.verdict.verdict !== 'PASS' && readFindings(p.review).length === 0)
    .map((p) => p.review.split('\n').filter((line) => !VERDICT_RE.test(line)).join('\n').trim());
  const rank = (f: ReviewFinding): number => (f.blocks ? 0 : ['chặn', 'hiếm', 'góp ý'].indexOf(f.kind) + 1);
  const body = [...loose, ...findings.sort((a, b) => rank(a) - rank(b)).map((f) => f.text)].filter(Boolean);
  return {
    review: [`VERDICT: ${verdict ?? 'chưa rõ'}`, ...(body.length > 0 ? body : ['Không thấy lỗi.'])].join('\n'),
    verdict: {
      verdict,
      source: verdicts.find((v) => v.verdict === verdict)?.source ?? 'missing',
      blocking: verdicts.reduce((sum, v) => sum + v.blocking, 0),
      overruled: verdicts.some((v) => v.overruled),
    },
  };
}
