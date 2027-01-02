import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterError,
  AdapterRegistry,
  ClaudeCodeCliAdapter,
  CodexCliAdapter,
  buildSanitizedClaudeEnv,
  buildSanitizedCodexEnv,
  classifyQuotaOrRateLimitError,
  resolveClaudeModelAndEffort,
  type CommandRunOptions,
  type CommandRunner,
} from '../src/adapters/index.ts';
import {
  PolicyGate,
  loadWorkdirPolicy,
  loadWorktreePolicy,
  redactSecrets,
} from '../src/policy/index.ts';
import {
  TheAssistantOrchestrator,
  SingleFlightTaskQueue,
  TaskExecutionEngine,
  WorktreeManager,
} from '../src/orchestrator/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function initTempGitWorkspace(prefix: string): {
  root: string;
  repoDir: string;
  worktreeRoot: string;
  cleanup: () => void;
} {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const repoDir = path.join(root, 'demo-repo');
  const worktreeRoot = path.join(root, '.worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreeRoot, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  return {
    root,
    repoDir,
    worktreeRoot,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function handoffJson(summary: string, status: 'ok' | 'error' = 'ok'): string {
  return JSON.stringify({
    schemaVersion: 1,
    source: 'mock',
    status,
    summary,
    reply: summary,
    touchedFiles: [],
    commands: [],
    actions: [],
    verifyStatus: 'PASS',
    done: true,
  });
}

test('default ClaudeCodeCliAdapter and CodexCliAdapter remain fail-closed NOT_IMPLEMENTED stubs', async () => {
  const claude = new ClaudeCodeCliAdapter();
  const codex = new CodexCliAdapter();
  assert.equal(claude.status, 'stub');
  assert.equal(codex.status, 'stub');

  await assert.rejects(
    () => claude.execute({ runId: 'r1', prompt: 'hi', mode: 'plan' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'NOT_IMPLEMENTED',
  );
  await assert.rejects(
    () => codex.execute({ runId: 'r2', prompt: 'hi', mode: 'plan' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'NOT_IMPLEMENTED',
  );
});

test('enabled ClaudeCodeCliAdapter sanitizes env, handles plan vs turbo, resumes session, and records 429 cooldown', async () => {
  const sanitized = buildSanitizedClaudeEnv({
    HOME: '/home/dev',
    PATH: '/usr/bin',
    DISCORD_BOT_TOKEN: 'secret-discord',
    OPENAI_API_KEY: 'sk-openai-secret',
    ANTHROPIC_API_KEY: 'sk-ant-ok',
    CLAUDE_CONFIG_DIR: '/home/dev/.claude',
  });
  assert.equal(sanitized.HOME, '/home/dev');
  assert.equal(sanitized.ANTHROPIC_API_KEY, 'sk-ant-ok');
  assert.equal(sanitized.CLAUDE_CONFIG_DIR, '/home/dev/.claude');
  assert.equal(sanitized.DISCORD_BOT_TOKEN, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.CI, '1');

  const calls: Array<{ bin: string; args: readonly string[]; opts?: CommandRunOptions }> = [];
  const progress: string[] = [];
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    let callIdx = 0;
    const runner: CommandRunner = {
      async run(bin, args, opts) {
        calls.push({ bin, args, opts });
        callIdx += 1;
        if (callIdx <= 2) {
          const lines = [
            JSON.stringify({
              type: 'assistant',
              session_id: 'claude-sess-123',
              message: { content: [{ type: 'tool_use', name: 'Read' }] },
            }),
            JSON.stringify({
              type: 'result',
              session_id: 'claude-sess-123',
              result: handoffJson(`claude ok ${callIdx}`),
            }),
          ];
          for (const line of lines) opts?.onStdoutLine?.(line);
          return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'HTTP 429 Too Many Requests: rate limit exceeded' };
      },
    };

    const adapter = new ClaudeCodeCliAdapter({
      enabled: true,
      bin: 'claude',
      cooldownStore: store,
      runner,
      nowFn: () => 1_700_000_000_000,
    });
    assert.equal(adapter.status, 'ready');

    const r1 = await adapter.execute({
      runId: 'run-c1',
      prompt: 'audit code',
      mode: 'plan',
      model: 'claude-heavy-high',
      cwd: '/tmp/repo',
      extraDirs: ['/tmp/extra'],
      onProgress: (d) => progress.push(d),
    });
    assert.equal(r1.adapter, 'claude-code-cli');
    assert.equal(r1.conversationId, 'claude-sess-123');
    assert.equal(r1.resolvedModel, 'opus');
    assert.ok(calls[0]!.args.includes('--permission-mode'));
    assert.ok(calls[0]!.args.includes('plan'));
    assert.ok(calls[0]!.args.includes('--disallowedTools'));
    assert.ok(calls[0]!.args.includes('--add-dir'));
    assert.ok(progress.some((p) => p.includes('[claude] Tool: Read')));

    const r2 = await adapter.execute({
      runId: 'run-c2',
      prompt: 'edit file',
      mode: 'turbo',
      allowEdits: true,
      conversationId: r1.conversationId,
      model: 'heavy-high', // synthetic agy alias must be omitted
      cwd: '/tmp/repo',
    });
    assert.equal(r2.handoff.summary, 'claude ok 2');
    assert.ok(calls[1]!.args.includes('bypassPermissions'));
    assert.ok(calls[1]!.args.includes('--resume'));
    assert.ok(calls[1]!.args.includes('claude-sess-123'));
    assert.ok(!calls[1]!.args.includes('--model'));

    await assert.rejects(
      () => adapter.execute({ runId: 'run-c3', prompt: 'rate limited', mode: 'plan', groupId: 'claude' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'RATE_LIMITED',
    );
    const cooldowns = store.getActiveCooldownGroups(1_700_000_000_000);
    assert.equal(cooldowns.length, 1);
    assert.equal(cooldowns[0]!.groupId, 'claude');
    assert.equal(cooldowns[0]!.provider, 'claude-cli');
  } finally {
    store.close();
  }
});

test('enabled CodexCliAdapter sanitizes env, enforces sandbox/full-auto, resumes thread, and records quota cooldown', async () => {
  const sanitized = buildSanitizedCodexEnv({
    HOME: '/home/dev',
    PATH: '/usr/bin',
    DISCORD_BOT_TOKEN: 'secret-discord',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    OPENAI_API_KEY: 'sk-openai-ok',
    CODEX_HOME: '/home/dev/.codex',
  });
  assert.equal(sanitized.HOME, '/home/dev');
  assert.equal(sanitized.OPENAI_API_KEY, 'sk-openai-ok');
  assert.equal(sanitized.CODEX_HOME, '/home/dev/.codex');
  assert.equal(sanitized.DISCORD_BOT_TOKEN, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.CI, '1');

  const calls: Array<{ bin: string; args: readonly string[]; opts?: CommandRunOptions }> = [];
  const progress: string[] = [];
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    let callIdx = 0;
    const runner: CommandRunner = {
      async run(bin, args, opts) {
        calls.push({ bin, args, opts });
        callIdx += 1;
        if (callIdx <= 2) {
          const lines = [
            JSON.stringify({ type: 'thread.started', thread_id: 'codex-thr-999' }),
            JSON.stringify({ type: 'item.started', item: { type: 'command_execution' } }),
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: handoffJson(`codex ok ${callIdx}`) } }),
          ];
          for (const line of lines) opts?.onStdoutLine?.(line);
          return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'insufficient_quota: usage limit reached' };
      },
    };

    const adapter = new CodexCliAdapter({
      enabled: true,
      bin: 'codex',
      cooldownStore: store,
      runner,
      nowFn: () => 1_700_000_000_000,
    });
    assert.equal(adapter.status, 'ready');

    const r1 = await adapter.execute({
      runId: 'run-x1',
      prompt: 'plan review',
      mode: 'plan',
      cwd: '/tmp/repo',
      extraDirs: ['/tmp/extra'],
      model: 'codex-heavy-medium', // synthetic alias omitted
      onProgress: (d) => progress.push(d),
    });
    assert.equal(r1.adapter, 'codex-cli');
    assert.equal(r1.conversationId, 'codex-thr-999');
    assert.deepEqual(calls[0]!.args.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
    assert.ok(calls[0]!.args.includes('--sandbox'));
    assert.ok(calls[0]!.args.includes('read-only'));
    assert.ok(calls[0]!.args.includes('--cd'));
    assert.ok(calls[0]!.args.includes('--add-dir'));
    assert.ok(!calls[0]!.args.includes('--model'));
    assert.equal(calls[0]!.args.at(-1), '-');
    assert.ok(progress.some((p) => p.includes('[codex] command_execution')));

    const r2 = await adapter.execute({
      runId: 'run-x2',
      prompt: 'apply patch',
      mode: 'turbo',
      allowEdits: true,
      conversationId: r1.conversationId,
      model: 'gpt-5-codex',
      cwd: '/tmp/repo',
    });
    assert.equal(r2.handoff.summary, 'codex ok 2');
    assert.deepEqual(calls[1]!.args.slice(0, 3), ['exec', 'resume', 'codex-thr-999']);
    assert.ok(calls[1]!.args.includes('--full-auto'));
    assert.ok(calls[1]!.args.includes('gpt-5-codex'));

    await assert.rejects(
      () => adapter.execute({ runId: 'run-x3', prompt: 'quota', mode: 'plan', groupId: 'codex' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'QUOTA_EXHAUSTED',
    );
    const cooldowns = store.getActiveCooldownGroups(1_700_000_000_000);
    assert.equal(cooldowns.length, 1);
    assert.equal(cooldowns[0]!.groupId, 'codex');
    assert.equal(cooldowns[0]!.provider, 'codex-cli');
  } finally {
    store.close();
  }
});

test('shared thread worktree handoff reuses worktree while isolating per-harness sessions', async () => {
  const ws = initTempGitWorkspace('multi-cli-shared-wt-');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const receivedConvIds: Array<{ adapter: string; convId?: string; cwd?: string }> = [];

  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
    const worktreePolicy = loadWorktreePolicy({
      THE_ASSISTANT_WORKTREE_ROOT: ws.worktreeRoot,
      THE_ASSISTANT_ISOLATION_DEFAULT: 'none',
    }, workdirPolicy);
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      logDir: path.join(ws.root, 'logs'),
    });

    const adapterRegistry = new AdapterRegistry({
      adapters: {
        'claude-cli': {
          name: 'claude-code-cli',
          async execute(task) {
            receivedConvIds.push({ adapter: 'claude-code-cli', convId: task.conversationId, cwd: task.cwd });
            return {
              adapter: 'claude-code-cli',
              exitCode: 0,
              durationMs: 1,
              conversationId: 'claude-thread-sess-1',
              handoff: JSON.parse(handoffJson('claude turn done')),
            };
          },
        },
        'codex-cli': {
          name: 'codex-cli',
          async execute(task) {
            receivedConvIds.push({ adapter: 'codex-cli', convId: task.conversationId, cwd: task.cwd });
            return {
              adapter: 'codex-cli',
              exitCode: 0,
              durationMs: 1,
              conversationId: 'codex-thread-sess-1',
              handoff: JSON.parse(handoffJson('codex turn done')),
            };
          },
        },
      },
    });

    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
    });
    queue.start();

    const project = store.upsertProject({
      name: 'demo',
      discordChannelId: '158000000000000001',
      workdir: ws.repoDir,
      isolationMode: 'worktree',
      defaultMode: 'plan',
    });
    store.upsertThread({ threadId: 'thr-1', projectId: project.id, title: 'Multi-harness' });

    const t1 = store.enqueueTask({
      prompt: 'Turn 1 with Claude',
      workdir: ws.repoDir,
      mode: 'plan',
      isolationMode: 'worktree',
      harness: 'claude',
      source: 'discord:thread',
      requestedBy: 'user-1',
      channelId: project.discordChannelId,
      threadId: 'thr-1',
    });
    queue.kick();
    await waitForTaskDone(store, t1.id);

    const t2 = store.enqueueTask({
      prompt: 'Turn 2 with Codex',
      workdir: ws.repoDir,
      mode: 'plan',
      isolationMode: 'worktree',
      harness: 'codex',
      source: 'discord:thread',
      requestedBy: 'user-1',
      channelId: project.discordChannelId,
      threadId: 'thr-1',
    });
    queue.kick();
    await waitForTaskDone(store, t2.id);

    assert.equal(receivedConvIds.length, 2);
    assert.equal(receivedConvIds[0]!.adapter, 'claude-code-cli');
    assert.equal(receivedConvIds[0]!.convId, undefined);
    assert.equal(receivedConvIds[1]!.adapter, 'codex-cli');
    // Codex MUST NOT inherit Claude's session ID.
    assert.equal(receivedConvIds[1]!.convId, undefined);
    // Both turns MUST reuse the exact same worktree checkout.
    assert.equal(receivedConvIds[0]!.cwd, receivedConvIds[1]!.cwd);
    assert.equal(store.countActiveWorktrees(), 1);
    assert.equal(store.getThreadConversationId('thr-1', 'claude-cli'), 'claude-thread-sess-1');
    assert.equal(store.getThreadConversationId('thr-1', 'codex-cli'), 'codex-thread-sess-1');
    assert.equal(store.getThreadConversationId('thr-1', 'agy'), null);

    await queue.stop();
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('multi-CLI /run harness:all isolation:worktree creates separate worktrees per enabled harness', async () => {
  const ws = initTempGitWorkspace('multi-cli-fanout-');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
    const worktreePolicy = loadWorktreePolicy({
      THE_ASSISTANT_WORKTREE_ROOT: ws.worktreeRoot,
      THE_ASSISTANT_ISOLATION_DEFAULT: 'none',
    }, workdirPolicy);
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      logDir: path.join(ws.root, 'logs'),
    });

    const adapterRegistry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute() {
            return { adapter: 'agy-cli', exitCode: 0, durationMs: 1, handoff: JSON.parse(handoffJson('agy ok')) };
          },
        },
        'claude-cli': {
          name: 'claude-code-cli',
          async execute() {
            return { adapter: 'claude-code-cli', exitCode: 0, durationMs: 1, handoff: JSON.parse(handoffJson('claude ok')) };
          },
        },
        'codex-cli': {
          name: 'codex-cli',
          async execute() {
            return { adapter: 'codex-cli', exitCode: 0, durationMs: 1, handoff: JSON.parse(handoffJson('codex ok')) };
          },
        },
      },
    });

    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
    });
    queue.start();

    const resp = await queue.handleSlashCommand({
      commandName: 'run',
      options: {
        prompt: 'Compare architectures',
        workdir: ws.repoDir,
        isolation: 'worktree',
        harness: 'all',
      },
      channelId: '158000000000000099',
      guildId: '158000000000000000',
      userId: 'user-1',
      interactionId: 'int-1',
      interactionToken: 'tok-1',
      applicationId: 'app-1',
    });
    assert.match(resp.content, /Queued \*\*3\*\*/);

    const tasks = store.listTasks(10);
    assert.equal(tasks.length, 3);
    for (const t of tasks) {
      await waitForTaskDone(store, t.id);
    }

    const activeWts = store.listWorktrees({ status: 'active', limit: 10 });
    assert.equal(activeWts.length, 3);
    const branches = activeWts.map((w) => w.branchName).sort();
    assert.ok(branches.some((b) => b.includes('/agy-')));
    assert.ok(branches.some((b) => b.includes('/claude-')));
    assert.ok(branches.some((b) => b.includes('/codex-')));
    assert.equal(new Set(activeWts.map((w) => w.worktreePath)).size, 3);

    await queue.stop();
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('read-only plan tasks from radar and skill merge force isolationMode=none even when project uses worktree', async () => {
  const ws = initTempGitWorkspace('multi-cli-plan-iso-');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
    const worktreePolicy = loadWorktreePolicy({
      THE_ASSISTANT_WORKTREE_ROOT: ws.worktreeRoot,
      THE_ASSISTANT_ISOLATION_DEFAULT: 'worktree',
    }, workdirPolicy);
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      logDir: path.join(ws.root, 'logs'),
    });
    const adapterRegistry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute() {
            return { adapter: 'agy-cli', exitCode: 0, durationMs: 1, handoff: JSON.parse(handoffJson('plan done')) };
          },
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'worktree',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'worktree',
    });

    const project = store.upsertProject({
      name: 'demo',
      discordChannelId: '158000000000000005',
      workdir: ws.repoDir,
      isolationMode: 'worktree',
      defaultMode: 'turbo',
    });

    const skillProp = store.createProposal({
      kind: 'skill_candidate',
      title: 'sample-pattern',
      source: 'test',
      payload: {
        slug: 'sample-pattern',
        skillMarkdown: '# Sample',
        aiReview: { targetProject: 'demo' },
      },
    });
    const mergeOut = await queue.handleProposalDecision({
      proposalId: skillProp.id,
      action: 'merge',
      channelId: project.discordChannelId,
      userId: 'user-1',
      interactionId: 'i1',
      interactionToken: 't1',
    });
    assert.equal(mergeOut.accepted, true);

    const radarProp = store.createProposal({
      kind: 'hot_repo',
      title: 'example/repo',
      source: 'test',
      payload: {
        repoFullName: 'example/repo',
        htmlUrl: 'https://github.com/example/repo',
        selectedProjectId: project.id,
      },
    });
    store.resolveProposal(radarProp.id, 'approved', 'user-1', 'task_created:task_prev');
    const ideaOut = await queue.handleProposalDecision({
      proposalId: radarProp.id,
      action: 'idea',
      channelId: '158000000000009999',
      userId: 'user-1',
      interactionId: 'i2',
      interactionToken: 't2',
    });
    assert.equal(ideaOut.accepted, true);

    const tasks = store.listTasks(10);
    assert.equal(tasks.length, 2);
    for (const t of tasks) {
      assert.equal(t.mode, 'plan');
      assert.equal(t.isolationMode, 'none');
    }
    assert.equal(store.countActiveWorktrees(), 0);
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('Claude Pro OAuth env, redaction, model/effort normalization, --effort auto-retry, and quota patterns', async () => {
  const sanitized = buildSanitizedClaudeEnv({
    HOME: '/var/lib/test-user',
    PATH: '/usr/local/bin:/usr/bin',
    CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-secretvalue123456',
    CLAUDE_CONFIG_DIR: '/var/lib/test-user/.claude',
    DISCORD_BOT_TOKEN: 'discord-secret',
    OPENAI_API_KEY: 'sk-openai-secret',
  });
  assert.equal(sanitized.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-secretvalue123456');
  assert.equal(sanitized.CLAUDE_CONFIG_DIR, '/var/lib/test-user/.claude');
  assert.equal(sanitized.DISABLE_AUTOUPDATER, '1');
  assert.equal(sanitized.DISCORD_BOT_TOKEN, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, undefined);

  const redacted = redactSecrets('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-secretvalue123456 token sk-ant-oat01-othersecret987654');
  assert.equal(redacted.includes('secretvalue123456'), false);
  assert.equal(redacted.includes('othersecret987654'), false);

  assert.deepEqual(resolveClaudeModelAndEffort('claude-heavy-high'), { model: 'opus', effort: 'high' });
  assert.deepEqual(resolveClaudeModelAndEffort('claude-opus-5-5-high'), { model: 'opus', effort: 'high' });
  assert.deepEqual(resolveClaudeModelAndEffort('sonnet', 'medium'), { model: 'sonnet', effort: 'medium' });
  assert.deepEqual(resolveClaudeModelAndEffort('haiku'), { model: 'haiku' });

  const calls: Array<{ args: readonly string[] }> = [];
  const runner: CommandRunner = {
    async run(_bin, args) {
      calls.push({ args });
      if (calls.length === 1) {
        return { exitCode: 1, stdout: '', stderr: "error: unknown option '--effort'" };
      }
      const line = JSON.stringify({ type: 'result', session_id: 's-retry', result: handoffJson('ok after strip') });
      return { exitCode: 0, stdout: line, stderr: '' };
    },
  };
  const adapter = new ClaudeCodeCliAdapter({ enabled: true, bin: 'claude', runner });
  const out = await adapter.execute({
    runId: 'r-effort-retry',
    prompt: 'review code',
    mode: 'plan',
    model: 'claude-opus-5-5-high',
  });
  assert.equal(out.handoff.summary, 'ok after strip');
  assert.equal(out.resolvedModel, 'opus');
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.args.includes('--model'));
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf('--model') + 1], 'opus');
  assert.ok(calls[0]!.args.includes('--effort'));
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf('--effort') + 1], 'high');
  assert.ok(!calls[1]!.args.includes('--effort'));

  const q1 = classifyQuotaOrRateLimitError({
    exitCode: 1,
    stderr: "You've hit your limit · resets 8pm (UTC)",
    groupId: 'claude-opus',
    provider: 'claude-cli',
    nowMs: 1_700_000_000_000,
  });
  assert.equal(q1?.reason, 'quota_exhausted');

  const q2 = classifyQuotaOrRateLimitError({
    exitCode: 1,
    stderr: '5-hour usage limit reached',
    groupId: 'claude-opus',
    provider: 'claude-cli',
    nowMs: 1_700_000_000_000,
  });
  assert.equal(q2?.reason, 'quota_exhausted');

  const q3 = classifyQuotaOrRateLimitError({
    exitCode: 1,
    stdout: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    stderr: '',
    groupId: 'claude-opus',
    provider: 'claude-cli',
    nowMs: 1_700_000_000_000,
  });
  assert.equal(q3?.reason, '429_rate_limit');

  const q4 = classifyQuotaOrRateLimitError({
    exitCode: 1,
    stderr: 'HTTP 529 API is overloaded',
    groupId: 'claude-opus',
    provider: 'claude-cli',
    nowMs: 1_700_000_000_000,
  });
  assert.equal(q4?.reason, '429_rate_limit');
});

test('TaskExecutionEngine passes preferredProvider claude-cli for explicit harness:claude and keeps routed groupId', async () => {
  const ws = initTempGitWorkspace('ta-claude-provider-');
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() {} },
    });
    const registry = new AdapterRegistry({
      claudeOptions: { enabled: true, bin: 'claude' },
    });
    const routeCalls: Array<{ method: string; opts?: Record<string, unknown> }> = [];
    const fakeCore = {
      async route(_tier: string, opts?: Record<string, unknown>) {
        routeCalls.push({ method: 'route', opts });
        return {
          ok: true,
          decision: {
            groupId: 'claude-opus',
            provider: 'claude-cli',
            modelId: 'opus',
            effectiveTier: 'high',
          },
        };
      },
      async routeAuto(_prompt: string, opts?: Record<string, unknown>) {
        routeCalls.push({ method: 'routeAuto', opts });
        return {
          ok: true,
          classification: { recommendedTier: 'high', loadLevel: 'NANG', workloadRole: 'deep_audit' },
          decision: {
            groupId: 'claude-opus',
            provider: 'claude-cli',
            modelId: 'opus',
            effectiveTier: 'high',
          },
        };
      },
    };
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: registry,
      workdirPolicy,
      coreAdapter: fakeCore as unknown as import('../src/adapters/core-cli-adapter.ts').CoreCliAdapter,
      skipBinaryExistsCheck: true,
    });

    const dry = await engine.executeTask({
      prompt: 'security audit auth module',
      workdir: ws.repoDir,
      mode: 'plan',
      tier: 'auto',
      harness: 'claude',
      dryRun: true,
    });
    assert.equal(routeCalls.length, 1);
    assert.equal(routeCalls[0]!.method, 'routeAuto');
    assert.equal(routeCalls[0]!.opts?.provider, 'claude-cli');
    assert.equal(dry.routeDecision.groupId, 'claude-opus');
    assert.equal(dry.routeDecision.modelId, 'opus');
    assert.equal(dry.routeDecision.driver, 'claude-cli');
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('TaskExecutionEngine fails over directly to claude-cli when agy-cli hits quota_exhausted or usage_threshold under harness:auto', async () => {
  const ws = initTempGitWorkspace('ta-agy-quota-failover-');
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 3 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      logDir: path.join(ws.root, 'logs'),
    });
    const registry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute() {
            store.setCooldown({
              groupId: 'neon-coding',
              provider: 'agy-cli',
              reason: 'usage_threshold',
              cooldownUntilMs: Date.now() + 600_000,
            });
            throw new AdapterError('USAGE_THRESHOLD', 'gemini-weekly remaining 3.27% <= 5%');
          },
        },
        'claude-cli': {
          name: 'claude-code-cli',
          async execute() {
            return {
              adapter: 'claude-code-cli',
              exitCode: 0,
              durationMs: 5,
              resolvedModel: 'opus',
              handoff: JSON.parse(handoffJson('completed on claude fallback')),
            };
          },
        },
      },
    });
    const routeCalls: Array<{ method: string; opts?: Record<string, unknown> }> = [];
    const fakeCore = {
      async routeAuto(_prompt: string, opts?: Record<string, unknown>) {
        routeCalls.push({ method: 'routeAuto', opts });
        return {
          ok: true,
          classification: { recommendedTier: 'high', loadLevel: 'NANG' },
          decision: {
            groupId: 'neon-coding',
            provider: 'agy-cli',
            modelId: 'gemini-4-neon-high',
            effectiveTier: 'high',
          },
        };
      },
      async route(_tier: string, opts?: Record<string, unknown>) {
        routeCalls.push({ method: 'route', opts });
        if (opts?.provider === 'claude-cli') {
          return {
            ok: true,
            decision: {
              groupId: 'claude-opus',
              provider: 'claude-cli',
              modelId: 'opus',
              effectiveTier: 'high',
            },
          };
        }
        return {
          ok: true,
          decision: {
            groupId: 'orchestrator-neon',
            provider: 'agy-cli',
            modelId: 'Orchestrator (Neon)',
            effectiveTier: 'high',
          },
        };
      },
    };
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: registry,
      workdirPolicy,
      coreAdapter: fakeCore as unknown as import('../src/adapters/core-cli-adapter.ts').CoreCliAdapter,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    const result = await engine.executeTask({
      prompt: 'audit architecture across repo',
      workdir: ws.repoDir,
      mode: 'plan',
      tier: 'auto',
      harness: 'auto',
    });

    assert.equal(result.stepOutcome?.outcome, 'auto_approved');
    assert.equal(result.workerName, 'claude-code-cli');
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.routeDecision.groupId, 'claude-opus');
    assert.equal(routeCalls.length, 2);
    assert.equal(routeCalls[0]!.method, 'routeAuto');
    assert.equal(routeCalls[1]!.method, 'route');
    assert.equal(routeCalls[1]!.opts?.provider, 'claude-cli');
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('SingleFlightTaskQueue skips agy checkUsage and usage recording when running on claude-code-cli', async () => {
  const ws = initTempGitWorkspace('ta-skip-agy-usage-');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
  const project = store.upsertProject({
    name: 'demo-repo',
    workdir: ws.repoDir,
    discordChannelId: '100000000000000099',
    busyInputMode: 'queue',
    defaultMode: 'plan',
    defaultTier: 'auto',
    isolationMode: 'none',
  });
  let checkUsageCalls = 0;
  let usageSeq = 0;
  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy,
    checkUsage: async () => {
      checkUsageCalls += 1;
      usageSeq += 1;
      const rem = usageSeq === 1 ? 10 : 8;
      return {
        ok: true,
        checkedBuckets: ['gemini-weekly'],
        buckets: [
          {
            bucket: 'gemini-weekly',
            remainingPercent: rem,
            usedPercent: 100 - rem,
            resetHint: null,
            resetAtMs: null,
          },
        ],
      };
    },
    engine: {
      async executeTask() {
        return {
          dryRun: false,
          runId: 'run_claude_1',
          workdir: ws.repoDir,
          effectiveCwd: ws.repoDir,
          workerName: 'claude-code-cli',
          mode: 'plan',
          isolation: 'none',
          routeDecision: {
            requestedTier: 'auto',
            effectiveTier: 'low',
            groupId: 'claude-sonnet',
            modelId: 'haiku',
            driver: 'claude-cli',
            source: 'core',
          },
          fallbackUsed: false,
          stepOutcome: {
            outcome: 'auto_approved',
            runId: 'run_claude_1',
            summary: 'ok',
            reply: 'ok',
            verifyStatus: 'PASS',
          },
        };
      },
    },
  });

  try {
    // 1) Explicit harness: 'claude' must never call checkUsage at all.
    const explicitTask = store.enqueueTask({
      prompt: 'hi claude',
      workdir: ws.repoDir,
      mode: 'plan',
      isolationMode: 'none',
      harness: 'claude',
      source: 'discord',
      requestedBy: 'discord:u1',
      channelId: project.discordChannelId,
    });
    queue.start();
    queue.kick();
    await waitForTaskDone(store, explicitTask.id);
    assert.equal(checkUsageCalls, 0);

    // 2) Auto harness that executes on claude-code-cli must not record gemini-weekly usage delta.
    const autoTask = store.enqueueTask({
      prompt: 'hi auto failover to claude',
      workdir: ws.repoDir,
      mode: 'plan',
      isolationMode: 'none',
      harness: 'auto',
      source: 'discord',
      requestedBy: 'discord:u1',
      channelId: project.discordChannelId,
    });
    queue.kick();
    await waitForTaskDone(store, autoTask.id);
    assert.equal(checkUsageCalls, 1);

    const analytics = store.getProjectUsageAnalytics(project.id, { period: 'all' });
    assert.equal(analytics.bucketDetails.length, 0);
    assert.equal(analytics.totalRuns, 0);
  } finally {
    queue.stop();
    store.close();
    ws.cleanup();
  }
});

test('public privacy check: templates and fleet scripts omit personal paths, non-example Tailscale IPs, and legacy names', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const files = [
    '.env.example',
    'README.md',
    'README.vi.md',
    'docs/SETUP.md',
    'docs/SETUP.vi.md',
    'docs/AI-SETUP.vi.md',
    'docs/REFERENCE.md',
    'docs/REFERENCE.vi.md',
    'install.sh',
    'deploy/install-user-service.sh',
    'deploy/fleet/install-linux-host.sh',
    'deploy/fleet/install-arm64-node.sh',
    'deploy/install-linux.sh',
    'deploy/systemd/the-assistant.service',
    'src/fleet/config.ts',
  ];
  const personalHomeRe = /\/home\/[a-z0-9_-]+\//i;
  const nonExampleCgnatRe = /\b100\.(?!64\.0\.)\d{1,3}\.\d{1,3}\b/;
  const legacyNamesRe = new RegExp(
    [
      ['cloud', 'assistant'].join('-'),
      ['antigravity', 'core'].join('-'),
      ['agy', 'core'].join('-'),
      'her' + 'mes',
      'or' + 'ca',
      'h' + '81',
    ].join('|'),
    'i',
  );
  for (const rel of files) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(personalHomeRe.test(content), false, `${rel} must not contain a personal /home/<user>/ path`);
    assert.equal(nonExampleCgnatRe.test(content), false, `${rel} must only use 100.64.0.* example CGNAT IPs`);
    assert.equal(legacyNamesRe.test(content), false, `${rel} must not contain legacy project/brand names`);
  }
});

test('deploy/install-linux.sh passes bash -n and enforces root/SUDO_USER, .env protection, and rollback', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const scriptPath = path.join(repoRoot, 'deploy/install-linux.sh');
  const content = fs.readFileSync(scriptPath, 'utf8');
  execFileSync('bash', ['-n', scriptPath], { stdio: 'pipe' });
  assert.match(content, /EUID\}"\s*-ne\s*0/);
  assert.match(content, /SUDO_USER/);
  assert.match(content, /--include='\.env\.example'/);
  assert.match(content, /--exclude='\.env\.\*'/);
  assert.match(content, /rollback\(/);
  assert.match(content, /chmod 2775 "\$\{WORKDIR\}"/);
  assert.doesNotMatch(content, /sed\s+-i/);
});

async function waitForTaskDone(store: AssistantStore, taskId: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = store.getTask(taskId);
    if (task && (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled')) {
      assert.equal(task.status, 'completed', `Task ${taskId} ended with ${task.status}: ${task.lastError ?? ''}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for task ${taskId}`);
}
