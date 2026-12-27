import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildDecomposePlanCardPayload,
  buildHandoffCardPayload,
  buildPreExecCardPayload,
  buildPreExecSettledUpdate,
  parsePanelCustomId,
} from '../src/discord/cards.ts';
import {
  buildDecomposePrompt,
  extractDecomposeGoal,
  parseDecomposeSubtasks,
} from '../src/orchestrator/decompose.ts';
import { parseNaturalLanguageIntent } from '../src/orchestrator/nl-intent.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { WorktreeManager } from '../src/orchestrator/worktree-manager.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';
import type { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';

test('decompose prompt and parser handle fenced JSON, raw JSON, limits, tiers and redaction', () => {
  const prompt = buildDecomposePrompt('Split auth and billing modules');
  assert.equal(extractDecomposeGoal(prompt), 'Split auth and billing modules');

  const fenced = [
    'Splitting into 2 independent subtasks:',
    '```json',
    JSON.stringify({
      subtasks: [
        { title: 'Auth API', prompt: 'Add login endpoint', tier: 'high', files: ['src/auth.ts'] },
        { title: 'Billing UI', prompt: 'Update billing page', tier: 'weird', files: ['src/billing.ts'] },
      ],
    }),
    '```',
  ].join('\n');
  const parsed = parseDecomposeSubtasks(fenced);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.tier, 'high');
  assert.equal(parsed[1]!.tier, 'medium');

  const rawOnly = JSON.stringify({
    subtasks: Array.from({ length: 8 }, (_, i) => ({
      title: `Task ${i + 1}`,
      prompt: `Do work ${i + 1}`,
      tier: i === 0 ? 'fast' : 'low',
    })),
  });
  const capped = parseDecomposeSubtasks(rawOnly);
  assert.equal(capped.length, 6);
  assert.equal(capped[0]!.tier, 'low');

  assert.deepEqual(parseDecomposeSubtasks('{"subtasks":[{"title":"Only one","prompt":"x"}]}'), []);
  assert.deepEqual(parseDecomposeSubtasks('no json here'), []);
});

test('NL intent recognizes decompose / chia nho / song song modifiers', () => {
  const parsed = parseNaturalLanguageIntent('xài claude + chia nhỏ: xây dựng trang dashboard');
  assert.equal(parsed.kind, 'task');
  assert.equal(parsed.taskOverrides?.workflow, 'decompose');
  assert.equal(parsed.taskOverrides?.mode, 'plan');
  assert.equal(parsed.cleanedPrompt, 'xây dựng trang dashboard');
});

test('cards emit mobile @mention with allowed_mentions and settled cleanup updates', () => {
  const uid = '123456789012345678';
  const preExec = buildPreExecCardPayload({
    requestId: '0123456789abcdef',
    runId: 'run_1',
    tool: 'run_command',
    subject: 'rm -rf build',
    reasons: ['FILE_DELETION'],
    mentionUserIds: [uid, 'not-a-snowflake', uid],
  });
  assert.equal(preExec.content?.includes(`<@${uid}>`), true);
  assert.deepEqual(preExec.allowed_mentions, { users: [uid] });

  const settled = buildPreExecSettledUpdate({
    tool: 'run_command',
    subject: 'rm -rf build',
    runId: 'run_1',
    status: 'timeout',
    by: 'timeout',
  });
  assert.deepEqual(settled.components, []);
  assert.match(settled.embeds[0]!.title, /Hết giờ/);

  const handoff = buildHandoffCardPayload({
    hitlId: 'hitl_1',
    runId: 'run_1',
    taskTitle: 'Test',
    riskLevel: 'HIGH',
    summary: 'summary',
    reasons: ['reason'],
    consecutiveErrors: 0,
    verifyStatus: 'PASS',
    mentionUserIds: [uid],
  });
  assert.equal(handoff.content?.includes(`<@${uid}>`), true);
  assert.deepEqual(handoff.allowed_mentions, { users: [uid] });

  const planCard = buildDecomposePlanCardPayload({
    planId: 'dec_abc123',
    goal: 'Big goal',
    subtasks: [
      { title: 'A', tier: 'low', files: ['a.ts'] },
      { title: 'B', tier: 'medium', files: ['b.ts'] },
    ],
    mode: 'turbo',
    status: 'pending',
    mentionUserIds: [uid],
  });
  assert.deepEqual(planCard.allowed_mentions, { users: [uid] });
  const runBtnId = (planCard.components[0]!.components[0] as { custom_id: string }).custom_id;
  assert.deepEqual(parsePanelCustomId(runBtnId), { scope: 'decompose', action: 'run', target: 'dec_abc123' });
});

test('workflow:decompose posts plan card and runs subtasks concurrently in separate worktrees', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'decomp-root-'));
  const repo = path.join(root, 'repo');
  const wtRoot = path.join(root, '.worktrees');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git('add', 'README.md');
  git('commit', '-qm', 'init');

  const store = new AssistantStore({ dbPath: ':memory:' });
  const workdirPolicy = { defaultWorkdir: root, allowedRoots: [root] };
  const worktreePolicy = { worktreeRoot: wtRoot, defaultIsolation: 'none' as const, maxActiveWorktrees: 8, ttlHours: 24 };
  const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });
  const sent: Array<{ channelId: string; payload: unknown }> = [];
  let inFlight = 0;
  let peak = 0;

  const engine = {
    listEnabledHarnesses: () => ['agy'],
    executeTask: async (input: { prompt: string; runId?: string; source?: string }) => {
      if (input.prompt.includes('[WORKFLOW: DECOMPOSE]')) {
        return {
          runId: 'run_plan',
          workerName: 'agy-cli',
          mode: 'plan',
          isolation: 'none',
          fallbackUsed: false,
          routeDecision: { requestedTier: 'auto', effectiveTier: 'medium', groupId: 'g', modelId: 'm' },
          stepOutcome: {
            outcome: 'auto_approved',
            summary: 'planned',
            reply: [
              'Split plan (2 subtasks):',
              '```json',
              JSON.stringify({
                subtasks: [
                  { title: 'Part A', prompt: 'Implement part A', tier: 'low', files: ['a.ts'] },
                  { title: 'Part B', prompt: 'Implement part B', tier: 'medium', files: ['b.ts'] },
                ],
              }),
              '```',
            ].join('\n'),
          },
        };
      }
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 120));
      inFlight -= 1;
      return {
        runId: input.runId ?? `run_${Math.random()}`,
        workerName: 'agy-cli',
        mode: 'accept-edits',
        isolation: 'worktree',
        fallbackUsed: false,
        routeDecision: { requestedTier: 'low', effectiveTier: 'low', groupId: 'g', modelId: 'm' },
        stepOutcome: { outcome: 'auto_approved', summary: 'done', reply: 'ok' },
      };
    },
  } as unknown as TaskExecutionEngine;

  const queue = new SingleFlightTaskQueue({
    store,
    engine,
    workdirPolicy,
    worktreeManager,
    maxConcurrentTasks: 2,
    defaultChannelId: '111111111111111111',
    notifyUserIds: ['222222222222222222'],
    notifier: {
      sendMessageToChannel: async (channelId, payload) => {
        sent.push({ channelId, payload });
        return { channelId, messageId: `m_${sent.length}` };
      },
      editChannelMessage: async () => true,
    },
  });

  try {
    store.upsertProject({
      id: 'proj_1',
      name: 'demo',
      workdir: repo,
      discordChannelId: '111111111111111111',
      defaultMode: 'accept-edits',
      isolationMode: 'none',
      busyInputMode: 'queue',
    });
    store.upsertThread({
      threadId: '333333333333333333',
      projectId: 'proj_1',
      title: 'decompose thread',
      status: 'active',
    });

    queue.start();
    const res = await queue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'Build A and B', workflow: 'decompose' },
      channelId: '111111111111111111',
      userId: '222222222222222222',
      interactionId: 'int_1',
      interactionToken: 'tok_1',
      applicationId: 'app_1',
    });
    assert.match(res.content, /Queued task/);
    await queue.waitForIdle();

    const planMsg = sent.find((m) => {
      const p = m.payload as { components?: Array<{ components: Array<{ custom_id?: string }> }> };
      return p.components?.[0]?.components?.[0]?.custom_id?.startsWith('panel:decompose:run:');
    });
    assert.ok(planMsg, 'decompose plan card should be posted');
    const customId = (planMsg.payload as { components: Array<{ components: Array<{ custom_id: string }> }> })
      .components[0]!.components[0]!.custom_id;
    const parsed = parsePanelCustomId(customId)!;

    const action = await queue.handlePanelAction({
      scope: parsed.scope,
      action: parsed.action,
      target: parsed.target,
      channelId: '333333333333333333',
      userId: '222222222222222222',
      interactionId: 'int_2',
      interactionToken: 'tok_2',
      applicationId: 'app_1',
    });
    assert.equal(action.accepted, true);
    await queue.waitForIdle();
    assert.equal(peak >= 2, true, `Expected subtasks to run in parallel, peak=${peak}`);
  } finally {
    await queue.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
