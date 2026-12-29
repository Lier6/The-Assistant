import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AdapterRegistry } from '../src/adapters/registry.ts';
import {
  AdapterError,
  type WorkerAdapter,
  type WorkerExecutionResult,
  type WorkerTaskInput,
} from '../src/adapters/types.ts';
import {
  createWorktreeFollowup,
  isAutoReviewQuotaFailure,
} from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function makeWorktreeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-review-failover-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const project = store.upsertProject({ name: 'P', workdir: root, discordChannelId: 'c1' });
  const wt = store.createWorktree({
    projectId: project.id,
    threadId: null,
    repoWorkdir: root,
    worktreePath: root,
    branchName: 'the-assistant/review-failover',
    baseSha,
  });
  return {
    store,
    wt,
    cleanup() {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeResult(adapter: string, reply = 'VERDICT: PASS\n- Không thấy lỗi.'): WorkerExecutionResult {
  return {
    adapter,
    exitCode: 0,
    durationMs: 10,
    handoff: {
      schemaVersion: 1,
      source: adapter,
      status: 'ok',
      summary: 'ok',
      reply,
      touchedFiles: [],
      commands: [],
      actions: [],
      verifyStatus: 'SKIPPED',
    },
  };
}

function makeMockAdapter(
  name: string,
  handler: (task: WorkerTaskInput) => Promise<WorkerExecutionResult>,
  status?: 'stub' | 'ready',
): WorkerAdapter & { status?: 'stub' | 'ready' } {
  return {
    name,
    ...(status ? { status } : {}),
    execute: handler,
  };
}

test('auto-review fails over from agy USAGE_THRESHOLD to enabled claude-cli', async () => {
  const fx = makeWorktreeFixture();
  try {
    const calls: Array<{ driver: string; runId: string }> = [];
    const logs: Array<{ level: string; eventType: string; message: string }> = [];
    const messages: string[] = [];

    const registry = new AdapterRegistry({
      adapters: {
        agy: makeMockAdapter('agy-cli', async (task) => {
          calls.push({ driver: 'agy', runId: task.runId });
          throw new AdapterError('USAGE_THRESHOLD', 'Đã chặn pre-flight nhóm "agy-cli": quota "3p-weekly" chỉ còn 0%');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async (task) => {
          calls.push({ driver: 'claude-cli', runId: task.runId });
          return makeResult('claude-code-cli', 'VERDICT: PASS\n- Đã soát diff ổn.');
        }),
        'codex-cli': makeMockAdapter('codex-cli', async () => {
          throw new Error('should not be called');
        }, 'stub'),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      onLog: (level, eventType, message) => logs.push({ level, eventType, message }),
      send: async (_ch, content) => void messages.push(content),
    });

    await followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r1', workerName: 'agy-cli' });

    assert.deepEqual(calls, [
      { driver: 'agy', runId: 'r1-review' },
      { driver: 'claude-cli', runId: 'r1-review-claude-cli' },
    ]);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /Auto-review.*claude-code-cli — tự chuyển sau khi agy hết quota/);
    assert.match(messages[0]!, /VERDICT: PASS/);
    assert.ok(logs.some((l) => l.eventType === 'auto_review_cli_failover'));
  } finally {
    fx.cleanup();
  }
});

test('auto-review prioritizes fallback CLIs not currently in cooldown', async () => {
  const fx = makeWorktreeFixture();
  try {
    const nowMs = 1_700_000_000_000;
    fx.store.setCooldown({
      groupId: 'claude-sonnet',
      provider: 'claude-cli',
      reason: 'quota_exhausted',
      cooldownUntilMs: nowMs + 60_000,
      nowMs,
    });

    const order: string[] = [];
    const messages: string[] = [];
    const registry = new AdapterRegistry({
      adapters: {
        agy: makeMockAdapter('agy-cli', async () => {
          order.push('agy');
          throw new AdapterError('QUOTA_EXHAUSTED', 'agy quota exceeded');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async () => {
          order.push('claude-cli');
          return makeResult('claude-code-cli');
        }),
        'codex-cli': makeMockAdapter('codex-cli', async () => {
          order.push('codex-cli');
          return makeResult('codex-cli', 'VERDICT: PASS\n- codex ok.');
        }),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      nowFn: () => nowMs,
      send: async (_ch, content) => void messages.push(content),
    });

    await followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r2', workerName: 'agy-cli' });

    assert.deepEqual(order, ['agy', 'codex-cli']);
    assert.match(messages[0]!, /codex-cli — tự chuyển sau khi agy hết quota/);
  } finally {
    fx.cleanup();
  }
});

test('auto-review skips disabled stubs and cascades across multiple CLIs including custom CLI', async () => {
  const fx = makeWorktreeFixture();
  try {
    const order: string[] = [];
    const messages: string[] = [];
    const registry = new AdapterRegistry({
      adapters: {
        agy: makeMockAdapter('agy-cli', async () => {
          order.push('agy');
          throw new AdapterError('USAGE_THRESHOLD', 'quota 0%');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async () => {
          order.push('claude-cli');
          throw new Error('stub should be skipped');
        }, 'stub'),
        'codex-cli': makeMockAdapter('codex-cli', async () => {
          order.push('codex-cli');
          throw new AdapterError('RATE_LIMITED', 'HTTP 429 too many requests');
        }),
        opencode: makeMockAdapter('opencode', async () => {
          order.push('opencode');
          return makeResult('opencode', 'VERDICT: PASS\n- opencode ok.');
        }),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      send: async (_ch, content) => void messages.push(content),
    });

    await followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r3', workerName: 'agy-cli' });

    assert.deepEqual(order, ['agy', 'codex-cli', 'opencode']);
    assert.match(messages[0]!, /opencode — tự chuyển sau khi agy, codex-cli hết quota/);
  } finally {
    fx.cleanup();
  }
});

test('auto-review reports all tried CLIs and rethrows when every enabled CLI is exhausted', async () => {
  const fx = makeWorktreeFixture();
  try {
    const messages: string[] = [];
    const registry = new AdapterRegistry({
      adapters: {
        agy: makeMockAdapter('agy-cli', async () => {
          throw new AdapterError('USAGE_THRESHOLD', 'quota 0%');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async () => {
          throw new AdapterError('QUOTA_EXHAUSTED', 'weekly limit reached');
        }),
        'codex-cli': makeMockAdapter('codex-cli', async () => {
          throw new Error('stub should be skipped');
        }, 'stub'),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      send: async (_ch, content) => void messages.push(content),
    });

    await assert.rejects(
      followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r4', workerName: 'agy-cli' }),
      /weekly limit reached/,
    );
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /Chưa auto-review được.*agy → claude-cli.*hết quota/);
  } finally {
    fx.cleanup();
  }
});

test('auto-review does not fail over on non-quota errors like AUTH_REQUIRED', async () => {
  const fx = makeWorktreeFixture();
  try {
    let claudeCalled = false;
    const messages: string[] = [];
    const registry = new AdapterRegistry({
      adapters: {
        agy: makeMockAdapter('agy-cli', async () => {
          throw new AdapterError('AUTH_REQUIRED', 'please sign in');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async () => {
          claudeCalled = true;
          return makeResult('claude-code-cli');
        }),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      send: async (_ch, content) => void messages.push(content),
    });

    await assert.rejects(
      followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r5', workerName: 'agy-cli' }),
      /please sign in/,
    );
    assert.equal(claudeCalled, false);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /Chưa auto-review được\*\*, diff này chưa ai soát/);
  } finally {
    fx.cleanup();
  }
});

test('custom CLI CLI_FAILED with HTTP 429 or quota message triggers failover', async () => {
  assert.equal(isAutoReviewQuotaFailure(new AdapterError('CLI_FAILED', 'opencode exited 1: HTTP 429 too many requests')), true);
  assert.equal(isAutoReviewQuotaFailure(new AdapterError('CLI_FAILED', 'opencode exited 1: quota exceeded')), true);
  assert.equal(isAutoReviewQuotaFailure(new AdapterError('CLI_FAILED', 'syntax error')), false);
  assert.equal(isAutoReviewQuotaFailure(new AdapterError('AUTH_REQUIRED', 'quota exceeded')), false);

  const fx = makeWorktreeFixture();
  try {
    const order: string[] = [];
    const registry = new AdapterRegistry({
      adapters: {
        opencode: makeMockAdapter('opencode', async () => {
          order.push('opencode');
          throw new AdapterError('CLI_FAILED', 'opencode exited 1: HTTP 429 rate limited');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async () => {
          order.push('claude-cli');
          return makeResult('claude-code-cli');
        }),
        agy: makeMockAdapter('agy-cli', async () => {
          order.push('agy');
          throw new Error('stub');
        }, 'stub'),
        'codex-cli': makeMockAdapter('codex-cli', async () => {
          order.push('codex-cli');
          throw new Error('stub');
        }, 'stub'),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      send: async () => {},
    });

    await followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r6', workerName: 'opencode' });
    assert.deepEqual(order, ['opencode', 'claude-cli']);
  } finally {
    fx.cleanup();
  }
});

test('auto-review forwards resolveReviewTarget model and groupId per candidate CLI', async () => {
  const fx = makeWorktreeFixture();
  try {
    const seen: Array<{ driver: string; model?: string; groupId?: string }> = [];
    const registry = new AdapterRegistry({
      adapters: {
        agy: makeMockAdapter('agy-cli', async (task) => {
          seen.push({ driver: 'agy', model: task.model, groupId: task.groupId });
          throw new AdapterError('USAGE_THRESHOLD', 'gemini quota 0%');
        }),
        'claude-cli': makeMockAdapter('claude-code-cli', async (task) => {
          seen.push({ driver: 'claude-cli', model: task.model, groupId: task.groupId });
          return makeResult('claude-code-cli');
        }),
        'codex-cli': makeMockAdapter('codex-cli', async () => {
          throw new Error('stub');
        }, 'stub'),
      },
    });

    const followup = createWorktreeFollowup({
      store: fx.store,
      adapterRegistry: registry,
      autoReview: true,
      resolveReviewTarget: async (driver) => {
        if (driver === 'agy') return { model: 'gemini-helium-medium', groupId: 'light-ops' };
        if (driver === 'claude-cli') return { model: 'sonnet', groupId: 'claude-sonnet' };
        return undefined;
      },
      send: async () => {},
    });

    await followup({ worktreeId: fx.wt.id, channelId: 'c1', runId: 'r7', workerName: 'agy-cli' });

    assert.deepEqual(seen, [
      { driver: 'agy', model: 'gemini-helium-medium', groupId: 'light-ops' },
      { driver: 'claude-cli', model: 'sonnet', groupId: 'claude-sonnet' },
    ]);
  } finally {
    fx.cleanup();
  }
});
