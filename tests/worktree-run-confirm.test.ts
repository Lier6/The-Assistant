import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import {
  COPY_COMMAND_CUSTOM_ID,
  WORKTREE_RAN_CUSTOM_ID,
  buildReplyMessagePayload,
  buildWorktreeRanConfirmCard,
  unframeCommand,
} from '../src/discord/cards.ts';
import { loadDiscordConfig } from '../src/discord/config.ts';
import { DiscordGatewayClient, type PanelActionEvent, type PanelActionOutcome } from '../src/discord/gateway.ts';
import {
  SingleFlightTaskQueue,
  TaskExecutionEngine,
  TheAssistantOrchestrator,
  WorktreeManager,
} from '../src/orchestrator/index.ts';
import {
  PolicyGate,
  extractExplicitBranchTokens,
  isWorktreeDoneCommand,
  loadWorkdirPolicy,
  loadWorktreePolicy,
  matchWorktreesForCommand,
} from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGitSync(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  }).trim();
}

function initGitRepo(repoDir: string, gitignore = ''): string {
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(['init', '-b', 'main'], repoDir);
  runGitSync(['config', 'user.name', 'Test Bot'], repoDir);
  runGitSync(['config', 'user.email', 'test@example.invalid'], repoDir);
  runGitSync(['config', 'core.autocrlf', 'false'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  if (gitignore) {
    fs.writeFileSync(path.join(repoDir, '.gitignore'), gitignore, 'utf8');
  }
  runGitSync(['add', '.'], repoDir);
  runGitSync(['commit', '-m', 'chore: initial'], repoDir);
  return runGitSync(['rev-parse', 'HEAD'], repoDir);
}

function createHarness(opts: {
  repos: string[];
  gitignore?: string;
  nowMs?: number;
}) {
  const base = makeTempDir('ta-wt-ran-');
  const root = path.join(base, 'workspaces');
  const worktreeRoot = path.join(root, '.worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });

  const repoDirs: Record<string, string> = {};
  for (const name of opts.repos) {
    const dir = path.join(root, name);
    initGitRepo(dir, opts.gitignore);
    repoDirs[name] = dir;
  }

  const dbPath = path.join(base, 'state.sqlite');
  const store = new AssistantStore({ dbPath });
  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }, { requireDefaultWorkdir: true });
  const worktreePolicy = loadWorktreePolicy({
    THE_ASSISTANT_ISOLATION_DEFAULT: 'none',
    THE_ASSISTANT_WORKTREE_ROOT: worktreeRoot,
    THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '10',
  }, workdirPolicy);

  const nowMs = opts.nowMs ?? Date.now();
  const manager = new WorktreeManager({
    store,
    workdirPolicy,
    worktreePolicy,
    nowFn: () => nowMs,
  });

  const sent: Array<{ channelId: string; payload: unknown }> = [];
  const edited: Array<{ channelId: string; messageId: string; payload: unknown }> = [];
  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
  });
  const engine = new TaskExecutionEngine({
    store,
    orchestrator,
    adapterRegistry: new AdapterRegistry({ adapters: {} }),
    workdirPolicy,
    worktreeManager: manager,
    defaultIsolation: 'none',
    agyCliBin: 'agy',
    skipBinaryExistsCheck: true,
  });
  const queue = new SingleFlightTaskQueue({
    store,
    engine,
    workdirPolicy,
    worktreeManager: manager,
    attachmentsDir: path.join(base, 'attachments'),
    nowFn: () => nowMs,
    notifier: {
      sendMessageToChannel: async (channelId, payload) => {
        sent.push({ channelId, payload });
        return { channelId, messageId: `msg-${sent.length}` };
      },
      editChannelMessage: async (channelId, messageId, payload) => {
        edited.push({ channelId, messageId, payload });
        return true;
      },
    },
  });

  const cleanup = () => {
    store.close();
    fs.rmSync(base, { recursive: true, force: true });
  };

  return { base, root, repoDirs, store, manager, queue, sent, edited, cleanup };
}

function makeBranchWorktree(
  repoDir: string,
  worktreeRoot: string,
  branch: string,
  dirName: string,
  opts: { commitFile?: string; mergeIntoMain?: boolean; dirtyFile?: string; ignoredFile?: string } = {},
): string {
  const wtPath = path.join(worktreeRoot, dirName);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  runGitSync(['worktree', 'add', '-b', branch, wtPath, 'main'], repoDir);
  if (opts.commitFile) {
    fs.writeFileSync(path.join(wtPath, opts.commitFile), `content:${branch}\n`, 'utf8');
    runGitSync(['add', opts.commitFile], wtPath);
    runGitSync(['commit', '-m', `feat: ${opts.commitFile}`], wtPath);
  }
  if (opts.mergeIntoMain) {
    runGitSync(['merge', '--no-ff', branch, '-m', `Merge ${branch}`], repoDir);
  }
  if (opts.dirtyFile) {
    fs.writeFileSync(path.join(wtPath, opts.dirtyFile), 'unsaved\n', 'utf8');
  }
  if (opts.ignoredFile) {
    const full = path.join(wtPath, opts.ignoredFile);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'local-only\n', 'utf8');
  }
  return wtPath;
}

test('command matching detects deploy/merge/restart commands and targets exact branches', () => {
  assert.equal(isWorktreeDoneCommand('bash deploy/merge-all.sh feat/demo'), true);
  assert.equal(isWorktreeDoneCommand('git merge --no-edit feat/demo'), true);
  assert.equal(isWorktreeDoneCommand('git cherry-pick abc123'), true);
  assert.equal(isWorktreeDoneCommand('git push && sudo systemctl restart app'), true);
  assert.equal(isWorktreeDoneCommand('git status'), false);
  assert.equal(isWorktreeDoneCommand('npm test'), false);

  assert.deepEqual(
    extractExplicitBranchTokens('bash /srv/workspaces/app/deploy/merge-all.sh feat/demo feat/two'),
    ['feat/demo', 'feat/two'],
  );
  assert.deepEqual(
    extractExplicitBranchTokens('git -C /tmp/repo merge --no-ff -m "Merge feat/quoted" refs/heads/feat/real'),
    ['feat/real'],
  );
  assert.deepEqual(extractExplicitBranchTokens('git merge --no-ff main'), []);
  assert.deepEqual(extractExplicitBranchTokens('git push && sudo systemctl restart app'), []);

  const wts = [
    { id: 'w1', branchName: 'feat/demo', threadId: 't-old-1' },
    { id: 'w2', branchName: 'feat/demo', threadId: 't-old-2' },
    { id: 'w3', branchName: 'feat/other', threadId: 't-current' },
  ];

  // Cross-repo exact branch match returns both w1 and w2, not unrelated w3.
  assert.deepEqual(
    matchWorktreesForCommand('bash deploy/merge-all.sh feat/demo', wts, 't-current').map((w) => w.id),
    ['w1', 'w2'],
  );

  // Explicit branch that is no longer active must NOT fall back to the current thread's worktree.
  assert.deepEqual(
    matchWorktreesForCommand('bash deploy/merge-all.sh feat/gone', wts, 't-current'),
    [],
  );

  // Branchless push/restart falls back to the current thread's worktree.
  assert.deepEqual(
    matchWorktreesForCommand('git push && sudo systemctl restart app', wts, 't-current').map((w) => w.id),
    ['w3'],
  );
});

test('buildReplyMessagePayload adds worktree confirm button without breaking Copy extraction', () => {
  const cmd = 'bash deploy/merge-all.sh feat/demo';
  const ready = buildReplyMessagePayload({ content: cmd, copyOnly: true }, { worktreeConfirm: 'ready' }) as Record<string, any>;
  assert.equal(unframeCommand(ready.content), cmd);
  assert.equal(ready.components[0].components[0].custom_id, COPY_COMMAND_CUSTOM_ID);
  assert.equal(ready.components[0].components[1].custom_id, WORKTREE_RAN_CUSTOM_ID);
  assert.equal(ready.components[0].components[1].disabled, undefined);

  const done = buildReplyMessagePayload({ content: cmd, copyOnly: true }, { worktreeConfirm: 'done' }) as Record<string, any>;
  assert.equal(unframeCommand(done.content), cmd);
  assert.equal(done.components[0].components[1].custom_id, WORKTREE_RAN_CUSTOM_ID);
  assert.equal(done.components[0].components[1].disabled, true);

  const fenced = buildReplyMessagePayload({ content: 'echo "```"', copyOnly: true }, { worktreeConfirm: 'ready' }) as Record<string, any>;
  assert.equal(fenced.components, undefined);

  const confirm = buildWorktreeRanConfirmCard({ lines: ['warn'], confirmKey: 'abc123' });
  assert.equal(confirm.components[0].components[0].custom_id, 'panel:worktree:ran_force:abc123');
  const blocked = buildWorktreeRanConfirmCard({ lines: ['blocked'], blocked: true });
  assert.equal(blocked.components.length, 0);
});

test('DiscordGatewayClient forwards messageContent and handles ephemeralCard immediately and deferred', async () => {
  const calls: Array<{ url: string; body: Record<string, any> }> = [];
  const seenEvents: PanelActionEvent[] = [];
  let nextOutcome: PanelActionOutcome = {
    accepted: true,
    ephemeralCard: buildWorktreeRanConfirmCard({ lines: ['Confirm?'], confirmKey: 'k1' }),
  };
  let delayMs = 0;

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig({
      DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
      DISCORD_APPLICATION_ID: '100000000000000001',
      DISCORD_GUILD_ID: '200000000000000001',
      DISCORD_CHANNEL_ID: '300000000000000001',
      DISCORD_ALLOWED_USER_IDS: '400000000000000001',
    }),
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
    }) as any,
    onHitlDecision: () => ({ accepted: true, decision: 'approved' }),
    onPanelAction: async (event) => {
      seenEvents.push(event);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return nextOutcome;
    },
  } as any);

  const click = () => (client as any).handleInteraction({
    type: 3,
    id: 'i1',
    token: 'tok1',
    channel_id: '300000000000000001',
    data: { custom_id: WORKTREE_RAN_CUSTOM_ID },
    member: { user: { id: '400000000000000001' } },
    message: { id: 'm1', content: '```bash\ngit merge --no-edit feat/demo\n```' },
  });

  // Immediate ephemeralCard.
  await click();
  assert.equal(seenEvents[0]!.messageContent, '```bash\ngit merge --no-edit feat/demo\n```');
  assert.equal(calls[0]!.body.type, 4);
  assert.equal(calls[0]!.body.data.flags, 64);
  assert.equal(calls[0]!.body.data.components[0].components[0].custom_id, 'panel:worktree:ran_force:k1');

  // Immediate updatedCard + message followup.
  calls.length = 0;
  nextOutcome = {
    accepted: true,
    updatedCard: { content: 'updated', components: [] },
    message: 'Đã xóa xong.',
  };
  await click();
  assert.equal(calls[0]!.body.type, 7);
  assert.equal(calls[1]!.url.endsWith('/webhooks/100000000000000001/tok1'), true);
  assert.equal(calls[1]!.body.content, 'Đã xóa xong.');
  assert.equal(calls[1]!.body.flags, 64);

  // Deferred ephemeralCard.
  calls.length = 0;
  delayMs = 1600;
  nextOutcome = {
    accepted: true,
    ephemeralCard: buildWorktreeRanConfirmCard({ lines: ['Deferred confirm'], confirmKey: 'k2' }),
  };
  await click();
  assert.equal(calls[0]!.body.type, 6);
  assert.equal(calls[1]!.url.endsWith('/webhooks/100000000000000001/tok1'), true);
  assert.equal(calls[1]!.body.content, 'Deferred confirm');
  assert.equal(calls[1]!.body.flags, 64);
  assert.equal(calls[1]!.body.components[0].components[0].custom_id, 'panel:worktree:ran_force:k2');
});

test('sendMarkdownToChannel attaches confirm button only when command matches an active worktree', async () => {
  const h = createHarness({ repos: ['repo-a'] });
  try {
    makeBranchWorktree(h.repoDirs['repo-a']!, path.join(h.root, '.worktrees'), 'feat/demo', 'wt-demo', {
      commitFile: 'a.txt',
      mergeIntoMain: true,
    });
    await h.manager.adoptWorktrees();

    await (h.queue as any).sendMarkdownToChannel('ch-new', [
      'Chạy lệnh sau:',
      '```bash',
      'bash deploy/merge-all.sh feat/demo',
      '```',
      '```bash',
      'bash deploy/merge-all.sh feat/missing',
      '```',
    ].join('\n'));

    const payloads = h.sent.map((s) => s.payload as Record<string, any>);
    const matched = payloads.find((p) => typeof p === 'object' && String(p.content).includes('feat/demo'));
    const unmatched = payloads.find((p) => typeof p === 'object' && String(p.content).includes('feat/missing'));
    assert.ok(matched, 'matched command payload should exist');
    assert.ok(unmatched, 'unmatched command payload should exist');
    assert.equal(matched.components[0].components.length, 2);
    assert.equal(matched.components[0].components[1].custom_id, WORKTREE_RAN_CUSTOM_ID);
    assert.equal(unmatched.components[0].components.length, 1);
  } finally {
    h.cleanup();
  }
});

test('1-click confirm removes merged multi-repo worktrees even within 1h idle and notifies old thread', async () => {
  const h = createHarness({ repos: ['repo-a', 'repo-b'] });
  try {
    const wtRoot = path.join(h.root, '.worktrees');
    const wtA = makeBranchWorktree(h.repoDirs['repo-a']!, wtRoot, 'feat/demo', 'repo-a-demo', {
      commitFile: 'a.txt',
      mergeIntoMain: true,
    });
    const wtB = makeBranchWorktree(h.repoDirs['repo-b']!, wtRoot, 'feat/demo', 'repo-b-demo', {
      commitFile: 'b.txt',
      mergeIntoMain: true,
    });
    // Also add an older clean merged worktree in repo-a to verify the 1-line hint.
    makeBranchWorktree(h.repoDirs['repo-a']!, wtRoot, 'feat/old-done', 'repo-a-old', {
      commitFile: 'old.txt',
      mergeIntoMain: true,
    });
    const baseShaA = runGitSync(['rev-parse', 'HEAD'], h.repoDirs['repo-a']!);
    const projA = h.store.upsertProject({
      name: 'repo-a',
      workdir: fs.realpathSync(h.repoDirs['repo-a']!),
      discordChannelId: 'ch-repo-a',
    });
    h.store.upsertThread({
      threadId: 't-old-thread',
      projectId: projA.id,
    });
    h.store.createWorktree({
      projectId: projA.id,
      threadId: 't-old-thread',
      repoWorkdir: fs.realpathSync(h.repoDirs['repo-a']!),
      worktreePath: fs.realpathSync(wtA),
      branchName: 'feat/demo',
      baseRef: 'main',
      baseSha: baseShaA,
      status: 'active',
      lastUsedAt: new Date().toISOString(),
    });
    await h.manager.adoptWorktrees();

    const command = 'bash deploy/merge-all.sh feat/demo';
    const outcome = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran',
      channelId: 't-new-thread',
      messageId: 'cmd-msg-1',
      messageContent: `\`\`\`bash\n${command}\n\`\`\``,
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 'tok1',
    });

    assert.equal(outcome.accepted, true);
    assert.equal(fs.existsSync(wtA), false);
    assert.equal(fs.existsSync(wtB), false);
    assert.equal((outcome.updatedCard as any).components[0].components[1].disabled, true);
    assert.match(outcome.message ?? '', /Đã xóa 2 worktree/);
    assert.match(outcome.message ?? '', /Cùng repo còn 1 worktree cũ đã xong/);

    // Old thread notified.
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(h.sent.some((m) => m.channelId === 't-old-thread' && String(m.payload).includes('feat/demo')));
  } finally {
    h.cleanup();
  }
});

test('unmerged worktree needs 2-click confirm, keeps branch, rejects stale fingerprint, and disables original command message', async () => {
  const h = createHarness({ repos: ['repo-a'] });
  try {
    const wtRoot = path.join(h.root, '.worktrees');
    const wt = makeBranchWorktree(h.repoDirs['repo-a']!, wtRoot, 'feat/unmerged', 'wt-unmerged', {
      commitFile: 'new.txt',
      mergeIntoMain: false,
    });
    await h.manager.adoptWorktrees();
    const cmd = 'bash deploy/merge-all.sh feat/unmerged';
    const messageContent = `\`\`\`bash\n${cmd}\n\`\`\``;

    // 1st click returns warning card without deleting.
    const first = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran',
      channelId: 't-new',
      messageId: 'cmd-99',
      messageContent,
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 'tok1',
    });
    assert.equal(first.accepted, true);
    assert.ok(first.ephemeralCard);
    assert.equal(fs.existsSync(wt), true);
    assert.match(first.ephemeralCard.content ?? '', /chưa merge 1 commit/);
    const forceId: string = first.ephemeralCard.components[0].components[0].custom_id;
    const staleKey = forceId.split(':').at(-1)!;

    // Mutate worktree before clicking confirm -> stale fingerprint must abort.
    fs.writeFileSync(path.join(wt, 'extra.txt'), 'changed\n', 'utf8');
    const stale = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran_force',
      target: staleKey,
      channelId: 't-new',
      userId: 'u1',
      interactionId: 'i2',
      interactionToken: 'tok2',
    });
    assert.equal(fs.existsSync(wt), true);
    assert.match(String((stale.updatedCard as any).content), /đã thay đổi/);

    // Re-click ran to get fresh confirm key, then ran_force removes worktree and keeps branch.
    const second = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran',
      channelId: 't-new',
      messageId: 'cmd-99',
      messageContent,
      userId: 'u1',
      interactionId: 'i3',
      interactionToken: 'tok3',
    });
    const freshKey = second.ephemeralCard!.components[0].components[0].custom_id.split(':').at(-1)!;
    const forced = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran_force',
      target: freshKey,
      channelId: 't-new',
      userId: 'u1',
      interactionId: 'i4',
      interactionToken: 'tok4',
    });
    assert.equal(fs.existsSync(wt), false);
    assert.match(String((forced.updatedCard as any).content), /giữ nhánh/);
    // Branch still exists in repo.
    const refOut = runGitSync(['show-ref', '--verify', 'refs/heads/feat/unmerged'], h.repoDirs['repo-a']!);
    assert.ok(refOut.includes('refs/heads/feat/unmerged'));
    // Original command message button disabled.
    const origEdit = h.edited.find((e) => e.channelId === 't-new' && e.messageId === 'cmd-99');
    assert.ok(origEdit);
    assert.equal((origEdit.payload as any).components[0].components[1].disabled, true);
  } finally {
    h.cleanup();
  }
});

test('merged worktree with ignored local files asks confirmation before deleting', async () => {
  const h = createHarness({ repos: ['repo-a'], gitignore: 'data/\n.env\n' });
  try {
    const wtRoot = path.join(h.root, '.worktrees');
    const wt = makeBranchWorktree(h.repoDirs['repo-a']!, wtRoot, 'feat/ignored', 'wt-ignored', {
      commitFile: 'ok.txt',
      mergeIntoMain: true,
      ignoredFile: 'data/test.txt',
    });
    await h.manager.adoptWorktrees();
    const first = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran',
      channelId: 't-cmd',
      messageId: 'm-ign',
      messageContent: '```bash\ngit merge --no-edit feat/ignored\n```',
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 'tok1',
    });
    assert.equal(fs.existsSync(wt), true);
    assert.ok(first.ephemeralCard);
    assert.match(first.ephemeralCard.content ?? '', /ignore/);
    const key = first.ephemeralCard.components[0].components[0].custom_id.split(':').at(-1)!;
    await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran_force',
      target: key,
      channelId: 't-cmd',
      userId: 'u1',
      interactionId: 'i2',
      interactionToken: 'tok2',
    });
    assert.equal(fs.existsSync(wt), false);
  } finally {
    h.cleanup();
  }
});

test('running task blocks worktree removal cleanly', async () => {
  const h = createHarness({ repos: ['repo-a'] });
  try {
    const wtRoot = path.join(h.root, '.worktrees');
    const wt = makeBranchWorktree(h.repoDirs['repo-a']!, wtRoot, 'feat/busy', 'wt-busy', {
      commitFile: 'ok.txt',
      mergeIntoMain: true,
    });
    await h.manager.adoptWorktrees();
    const rec = h.store.listWorktrees({ status: 'active' })[0]!;
    const task = h.store.enqueueTask({
      source: 'discord',
      requestedBy: 'u1',
      channelId: 't-busy',
      prompt: 'working',
      mode: 'turbo',
      workdir: h.repoDirs['repo-a']!,
      worktreeId: rec.id,
    });
    h.store.claimNextQueuedTask();
    assert.equal(h.store.hasActiveTaskUsingWorktree(rec.id), true, task.id);

    const outcome = await h.queue.handlePanelAction({
      scope: 'worktree',
      action: 'ran',
      channelId: 't-busy',
      messageId: 'm-busy',
      messageContent: '```bash\ngit merge --no-edit feat/busy\n```',
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 'tok1',
    });
    assert.equal(fs.existsSync(wt), true);
    assert.ok(outcome.ephemeralCard);
    assert.equal(outcome.ephemeralCard.components.length, 0);
    assert.match(outcome.ephemeralCard.content ?? '', /Đang có task chạy/);
  } finally {
    h.cleanup();
  }
});
