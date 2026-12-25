import type { WorkerHandoff } from '../adapters/types.ts';
import type { ReviewerVerdict } from '../policy/policy-gate.ts';

export interface HandoffReviewer {
  review(handoff: WorkerHandoff): Promise<ReviewerVerdict> | ReviewerVerdict;
}

export class DefaultHandoffReviewer implements HandoffReviewer {
  review(handoff: WorkerHandoff): ReviewerVerdict {
    const reasons: string[] = [];

    if (!handoff.summary || !handoff.summary.trim()) {
      reasons.push('Reviewer rejected empty handoff summary.');
    }
    if (handoff.status === 'error') {
      reasons.push('Worker reported status=error.');
    }
    if (handoff.status === 'blocked') {
      reasons.push('Worker reported status=blocked.');
    }
    if (handoff.verifyStatus === 'FAIL') {
      reasons.push('Verification status is FAIL.');
    }

    if (reasons.length > 0) {
      return {
        approved: false,
        riskOverride: 'HIGH',
        reasons,
      };
    }

    return {
      approved: true,
      reasons: [],
    };
  }
}
