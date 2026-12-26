import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkerHandoff } from '../src/adapters/types.ts';
import { buildHandoffCardPayload } from '../src/discord/cards.ts';
import { DefaultHandoffReviewer } from '../src/orchestrator/reviewer.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { shouldRequeueTaskOnHitlApproval, type HandoffRecord } from '../src/store/sqlite-store.ts';

const handoff: WorkerHandoff = {
  schemaVersion: 1, source: 'claude-code', status: 'ok', summary: '184/185 tests pass',
  touchedFiles: [], commands: [], actions: [], verifyStatus: 'FAIL',
};
const decide = (h: WorkerHandoff) => new PolicyGate().evaluate({
  handoff: h, consecutiveErrors: 0, reviewerVerdict: new DefaultHandoffReviewer().review(h),
}).decision;
const record = (payload: unknown) => [{ payload } as HandoffRecord];

test('verifyStatus=FAIL alone does not raise a HITL card, risky actions still do', () => {
  assert.equal(decide(handoff), 'AUTO_APPROVE');
  const blocked = { ...handoff, status: 'blocked' as const, summary: 'Chưa deploy (cần sudo).' };
  assert.equal(decide(blocked), 'AUTO_APPROVE');
  assert.equal(decide({ ...blocked, commands: ['sudo systemctl restart x'] }), 'HITL_REQUIRED');
  assert.equal(decide({ ...handoff, summary: 'ran sudo systemctl restart x' }), 'HITL_REQUIRED');
  assert.equal(decide({ ...handoff, status: 'error' }), 'HITL_REQUIRED');
  assert.equal(decide({ ...handoff, commands: ['git push origin main'] }), 'HITL_REQUIRED');
});

test('HITL approve re-runs only unfinished work', () => {
  assert.equal(shouldRequeueTaskOnHitlApproval(record(handoff)), false);
  assert.equal(shouldRequeueTaskOnHitlApproval(record({ ...handoff, done: false })), true);
  assert.equal(shouldRequeueTaskOnHitlApproval(record({ ...handoff, status: 'blocked' })), true);
});

test('HITL card title omits the attachment block', () => {
  const card = buildHandoffCardPayload({
    hitlId: 'hitl_1', runId: 'run_1', taskTitle: 'Fix bug\n\n[DISCORD_IMAGE_ATTACHMENTS]\nfiles',
    riskLevel: 'HIGH', summary: 's', reasons: [], consecutiveErrors: 0, verifyStatus: 'PASS',
  });
  assert.equal(card.embeds![0]!.title, '[HITL HIGH] Fix bug');
});
