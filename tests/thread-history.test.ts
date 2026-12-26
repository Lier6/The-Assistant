import assert from 'node:assert/strict';
import test from 'node:test';
import { buildThreadHistory } from '../src/orchestrator/thread-history.ts';
import type { AssistantStore, ThreadTurnRecord } from '../src/store/sqlite-store.ts';

const turn = (prompt: string, conversationId: string, status = 'completed'): ThreadTurnRecord => ({
  prompt,
  conversationId,
  status,
  lastError: status === 'failed' ? 'quota' : null,
  reply: `re ${prompt}`,
});

// Newest first, as the store returns them.
const store = {
  listThreadTurns: () => [turn('third', 'agy-1', 'failed'), turn('second', 'claude-1'), turn('first', 'agy-1')],
} as unknown as AssistantStore;

test('buildThreadHistory gives a new session every turn, oldest first', () => {
  const content = buildThreadHistory(store, 't1', undefined, undefined)!.content;
  assert.ok(content.indexOf('first') < content.indexOf('second'));
  assert.match(content, /turn failed: quota/);
});

test('buildThreadHistory gives a resumed session only the turns it has not seen', () => {
  const content = buildThreadHistory(store, 't1', undefined, 'claude-1')!.content;
  assert.match(content, /third/);
  assert.doesNotMatch(content, /second|first/);
  // A failed turn does not count as seen.
  assert.match(buildThreadHistory(store, 't1', undefined, 'agy-1')!.content, /third/);
});

test('buildThreadHistory keeps the reply of a failed turn when there is one', () => {
  const failed = (reply: string | null) =>
    ({
      listThreadTurns: () => [{ ...turn('ask', 'agy-1', 'failed'), reply }],
    }) as unknown as AssistantStore;
  assert.match(buildThreadHistory(failed('the work'), 't1', undefined, undefined)!.content, /turn failed: quota\)\nthe work$/);
  assert.match(buildThreadHistory(failed(null), 't1', undefined, undefined)!.content, /turn failed: quota\)$/);
});
