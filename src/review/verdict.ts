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

/** [Chặn] findings that can block: not an empty "[Chặn] Không có", nor one marked as not worth fixing. */
function countBlocking(review: string): number {
  const findings: string[] = [];
  for (const line of review.split('\n')) {
    if (FINDING_START.test(line)) findings.push(line);
    else if (findings.length > 0) findings[findings.length - 1] += `\n${line}`;
  }
  return findings.filter((finding) => {
    const [mark, kind] = FINDING_START.exec(finding)!;
    return kind!.toLowerCase() === 'chặn'
      && !NO_FINDING.test(finding.slice(mark.length).split('\n')[0]!)
      && !NOT_WORTH_FIXING.test(finding);
  }).length;
}

/** Reads the verdict of a review; without one the "review, fix" rounds cannot be counted and never end. */
export function readVerdict(handoff: Pick<WorkerHandoff, 'verdict'>, reviewText: string): ReviewVerdict {
  const review = reviewText.normalize('NFC');
  const blocking = countBlocking(review);
  const written = VERDICT_RE.exec(review)?.[1]?.toUpperCase() as 'PASS' | 'FAIL' | undefined;
  const given = handoff.verdict ?? written;
  if (given === 'FAIL' || (given === 'PASS' && blocking === 0)) {
    return { verdict: given, source: handoff.verdict ? 'json' : 'text', blocking, overruled: false };
  }
  if (blocking > 0) return { verdict: 'FAIL', source: 'findings', blocking, overruled: given === 'PASS' };
  return { verdict: undefined, source: 'missing', blocking, overruled: false };
}
