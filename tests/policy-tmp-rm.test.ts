import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkerHandoff } from '../src/adapters/types.ts';
import { PolicyGate, isSafeTmpScratchRemoval } from '../src/policy/policy-gate.ts';

function handoffWithCommand(command: string): WorkerHandoff {
  return {
    schemaVersion: 1,
    source: 'mock-worker',
    status: 'ok',
    summary: 'Cleaned verify scratch tree',
    touchedFiles: [],
    commands: [command],
    actions: [],
    verifyStatus: 'PASS',
  } as WorkerHandoff;
}

test('rm -rf on a single literal /tmp/agy-* scratch directory is auto-approved', () => {
  const gate = new PolicyGate();
  for (const cmd of [
    'rm -rf /tmp/agy-verify/tree',
    'rm -fr /tmp/agy-verify/tree',
    'rm -rf /tmp/agy-verify-1.2/tree_a',
  ]) {
    assert.equal(isSafeTmpScratchRemoval(cmd), true, `expected safe: ${cmd}`);
    const res = gate.evaluate({ handoff: handoffWithCommand(cmd), consecutiveErrors: 0 });
    assert.equal(res.decision, 'AUTO_APPROVE', `expected auto-approve: ${cmd}`);
    assert.ok(!res.matchedRules.includes('FILE_DELETION'));
  }
});

test('rm remains HITL for anything outside the narrow scratch allowlist', () => {
  const gate = new PolicyGate();
  const blocked = [
    'rm -rf /tmp/foo',
    'rm -rf /tmp/agy-verify/../../home',
    'rm -rf /tmp/agy-verify/..',
    'rm -rf /tmp/agy-*',
    'rm -rf /tmp/agy-$HOME',
    'rm -rf "/tmp/agy-verify/tree"',
    'rm -rf /tmp/agy-verify/tree/',
    'rm -rf /tmp/agy-verify/tree; echo ok',
    'rm -rf /tmp/agy-verify/tree && rm -rf /var',
    'rm -rf /tmp/agy-verify/tree | sh',
    'rm -rf /tmp/agy-a /tmp/agy-b',
    'rm -rf /tmp/agy-verify/.hidden',
    'rm -rf /home/operator/project',
    'rm -rf /tmp/agy-verify/tree > /dev/null',
  ];
  for (const cmd of blocked) {
    assert.equal(isSafeTmpScratchRemoval(cmd), false, `expected unsafe: ${cmd}`);
    const res = gate.evaluate({ handoff: handoffWithCommand(cmd), consecutiveErrors: 0 });
    assert.equal(res.decision, 'HITL_REQUIRED', `expected HITL: ${cmd}`);
    assert.ok(res.matchedRules.includes('FILE_DELETION'), `expected FILE_DELETION: ${cmd}`);
  }
});
