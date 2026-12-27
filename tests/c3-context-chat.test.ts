import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgyCliAdapter,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
  type CoreCliAdapter,
  type WorkerAdapter,
  type WorkerTaskInput,
} from '../src/adapters/index.ts';
import { splitDiscordMarkdown } from '../src/discord/cards.ts';
import type { DiscordConfig } from '../src/discord/config.ts';
import {
  discoverDynamicSkills,
  formatAssistantContextBlock,
  loadSoulDocument,
} from '../src/context/index.ts';
import { createDaemonRuntime } from '../src/orchestrator/daemon.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDiscordConfig(overrides: Partial<DiscordConfig> = {}): DiscordConfig {
  return {
    botToken: 'xoxb-fake-discord-bot-token-for-unit-tests-123456',
    channelId: '100000000000000001',
    allowedUserIds: new Set(['200000000000000001']),
    apiBaseUrl: 'http://127.0.0.1:9999/api/v10',
    gatewayUrl: 'ws://127.0.0.1:9999',
    applicationId: '300000000000000001',
    guildId: '400000000000000001',
    slashCommandsEnabled: true,
    ...overrides,
  };
}

class FakeRunner implements CommandRunner {
  readonly calls: Array<{ bin: string; args: string[]; opts?: CommandRunOptions }> = [];
  private readonly handler: (bin: string, args: string[], opts?: CommandRunOptions) => Promise<CommandRunResult>;

  constructor(
    handler: (bin: string, args: string[], opts?: CommandRunOptions) => Promise<CommandRunResult>,
  ) {
    this.handler = handler;
  }

  async run(bin: string, args: readonly string[], opts?: CommandRunOptions): Promise<CommandRunResult> {
    const copy = [...args];
    this.calls.push({ bin, args: copy, opts });
    return this.handler(bin, copy, opts);
  }
}

test('C3: loadSoulDocument, discoverDynamicSkills (skips disabled plugins), and formatAssistantContextBlock', () => {
  const root = makeTempDir('ta-c3-context-');
  try {
    const assistantHomeDir = path.join(root, '.the-assistant');
    const dynamicSkillsDir = path.join(assistantHomeDir, 'skills');
    const geminiConfigDir = path.join(root, '.gemini', 'config');
    const geminiSkillsDir = path.join(geminiConfigDir, 'skills');
    const enabledPluginSkill = path.join(geminiConfigDir, 'plugins', 'ops-pack', 'skills', 'deploy-check');
    const disabledPluginSkill = path.join(geminiConfigDir, 'plugins', 'disabled-pack', 'skills', 'hidden-skill');
    const customSkill = path.join(dynamicSkillsDir, 'service-doctor');
    const dupGeminiSkill = path.join(geminiSkillsDir, 'service-doctor');
    const uniqueGeminiSkill = path.join(geminiSkillsDir, 'spec-lite');

    fs.mkdirSync(customSkill, { recursive: true });
    fs.mkdirSync(dupGeminiSkill, { recursive: true });
    fs.mkdirSync(uniqueGeminiSkill, { recursive: true });
    fs.mkdirSync(enabledPluginSkill, { recursive: true });
    fs.mkdirSync(disabledPluginSkill, { recursive: true });

    const soulPath = path.join(assistantHomeDir, 'SOUL.md');
    fs.writeFileSync(soulPath, '# SOUL\nBe helpful in Vietnamese. Token=sk-secret-1234567890abcdef\n', 'utf8');

    fs.writeFileSync(
      path.join(customSkill, 'SKILL.md'),
      '---\nname: service-doctor\ndescription: Diagnose host services from dynamic skills hub.\n---\nBody',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dupGeminiSkill, 'SKILL.md'),
      '---\nname: service-doctor\ndescription: Should be overridden by dynamic skills hub.\n---\nBody',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uniqueGeminiSkill, 'SKILL.md'),
      '---\nname: spec-lite\ndescription: Lightweight spec workflow.\n---\nBody',
      'utf8',
    );
    fs.writeFileSync(
      path.join(enabledPluginSkill, 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Safe deployment checklist.\n---\nBody',
      'utf8',
    );
    fs.writeFileSync(
      path.join(disabledPluginSkill, 'SKILL.md'),
      '---\nname: hidden-skill\ndescription: Should not load.\n---\nBody',
      'utf8',
    );
    fs.writeFileSync(
      path.join(geminiConfigDir, 'config.json'),
      JSON.stringify({
        plugins: {
          'ops-pack': { enabled: true },
          'disabled-pack': { enabled: false },
        },
      }),
      'utf8',
    );

    const soul = loadSoulDocument(undefined, { homeDir: root, env: {} });
    assert.ok(soul);
    assert.match(soul.content, /Be helpful in Vietnamese/);
    assert.doesNotMatch(soul.content, /sk-secret-1234567890abcdef/);

    const skills = discoverDynamicSkills({
      homeDir: root,
      dynamicSkillsDir,
      geminiConfigDir,
    });
    const slugs = skills.map((s) => s.slug);
    assert.ok(slugs.includes('service-doctor'));
    assert.ok(slugs.includes('spec-lite'));
    assert.ok(slugs.includes('deploy-check'));
    assert.ok(!slugs.includes('hidden-skill'));
    // dynamic skills hub takes precedence over Gemini global for duplicate slug
    assert.equal(skills.find((s) => s.slug === 'service-doctor')?.source, 'dynamic');

    // Allowlist keeps matching skills + dynamic hub skills automatically; denylist wins over both
    const filtered = discoverDynamicSkills({
      homeDir: root,
      dynamicSkillsDir,
      geminiConfigDir,
      env: {
        THE_ASSISTANT_ALLOWED_SKILLS: 'spec-lite',
      },
    });
    assert.deepEqual(filtered.map((s) => s.slug).sort(), ['service-doctor', 'spec-lite']);

    const denied = discoverDynamicSkills({
      homeDir: root,
      dynamicSkillsDir,
      geminiConfigDir,
      env: {
        THE_ASSISTANT_ALLOWED_SKILLS: 'spec-lite,deploy-check',
        THE_ASSISTANT_DISABLED_SKILLS: 'service-doctor,deploy-check',
      },
    });
    assert.deepEqual(denied.map((s) => s.slug), ['spec-lite']);

    // Optional ~/.the-assistant/skills-filter.json works when no options/env are set
    fs.writeFileSync(
      path.join(assistantHomeDir, 'skills-filter.json'),
      JSON.stringify({ allowed: ['spec-lite', 'deploy-check'], disabled: ['deploy-check'] }),
      'utf8',
    );
    const fromFile = discoverDynamicSkills({
      homeDir: root,
      dynamicSkillsDir,
      geminiConfigDir,
      env: {},
    });
    assert.deepEqual(fromFile.map((s) => s.slug).sort(), ['service-doctor', 'spec-lite']);

    const block = formatAssistantContextBlock({
      soul: soul.content,
      skills,
      coreHandoffText: 'Lesson: always verify before reporting.',
      projectName: 'demo-shop',
      mode: 'turbo',
      tier: 'medium',
    });
    assert.match(block, /Project: demo-shop \| Mode: turbo \| Tier: medium/);
    assert.match(block, /### SOUL/);
    assert.match(block, /### Available Skills Hub/);
    assert.match(block, /service-doctor/);
    assert.match(block, /Memory & Verified Lessons/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('C3: splitDiscordMarkdown chunks under limit, keeps code fences balanced, and redacts secrets', () => {
  const codeBody = Array.from({ length: 45 }, (_, i) => `console.log("line-${i}-${'x'.repeat(30)}");`).join('\n');
  const raw = `Intro line with token=ghp_123456789012345678901234567890123456\n\n\`\`\`ts\n${codeBody}\n\`\`\`\n\nDone!`;
  const chunks = splitDiscordMarkdown(raw, 600);
  assert.ok(chunks.length >= 3, `expected >=3 chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 600, `chunk exceeded 600 chars: ${chunk.length}`);
    assert.doesNotMatch(chunk, /ghp_123456789012345678901234567890123456/);
    const fences = chunk.match(/```/g) ?? [];
    assert.equal(fences.length % 2, 0, `unbalanced code fences in chunk:\n${chunk}`);
  }
  assert.match(chunks[0], /```ts/);
  assert.match(chunks[chunks.length - 1], /Done!/);
});

test('C3: AgyCliAdapter supports 300s default timeout, live progress events, effort auto-heal, and chat fallback', async () => {
  const progressEvents: string[] = [];
  let attempt = 0;

  const runner = new FakeRunner(async (_bin, args, opts) => {
    attempt++;
    if (attempt === 1) {
      assert.equal(opts?.timeoutMs, 300_000, 'default timeoutMs must be 300s');
      assert.ok(args.includes('--effort'), 'initial call should include --effort');
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Error: target model does not support --effort parameter',
      };
    }
    assert.ok(!args.includes('--effort'), 'auto-heal retry must strip --effort');
    opts?.onStdoutLine?.(JSON.stringify({ event: 'tool_use', name: 'read_file' }));
    opts?.onStdoutLine?.(JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command' },
    }));
    opts?.onStdoutLine?.(JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'agent_response', state: 'DONE' },
    }));
    opts?.onStdoutLine?.(JSON.stringify({ event: 'assistant', message: { content: 'draft' } }));
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          conversation_id: 'conv_chat_1',
          response: 'Xin chào! Đã kiểm tra xong repo **demo-shop** — mọi thứ ổn.',
        },
      }),
      stderr: '',
    };
  });

  const adapter = new AgyCliAdapter({
    bin: 'agy',
    runner,
    preflightUsage: false,
  });

  const res = await adapter.execute({
    runId: 'run_c3_chat',
    prompt: 'check repo',
    cwd: process.cwd(),
    effort: 'medium',
    allowPlainTextChatFallback: true,
    onProgress: (detail) => progressEvents.push(detail),
  });

  assert.equal(attempt, 2);
  assert.equal(res.conversationId, 'conv_chat_1');
  assert.equal(res.handoff.status, 'ok');
  assert.equal(res.handoff.verifyStatus, 'SKIPPED');
  assert.match(res.handoff.reply ?? '', /Xin chào!/);
  assert.ok(progressEvents.some((p) => p.includes('read_file')));
  assert.ok(progressEvents.some((p) => p.includes('run_command')));
  assert.ok(progressEvents.some((p) => p.includes('Drafting response')));

  // Default (allowPlainTextChatFallback omitted/false) MUST still fail closed on plain text.
  const strictRunner = new FakeRunner(async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: 'plain text only' },
    }),
    stderr: '',
  }));
  const strictAdapter = new AgyCliAdapter({ bin: 'agy', runner: strictRunner, preflightUsage: false });
  await assert.rejects(
    () => strictAdapter.execute({ runId: 'run_strict', prompt: 'hi', cwd: process.cwd() }),
    /not a valid WorkerHandoff JSON object/,
  );

  // Leading progress lines + unfenced raw WorkerHandoff JSON (with ```bash inside reply)
  // must extract the structured handoff instead of dumping raw JSON to chat.
  const embeddedRaw = [
    'Đang chờ kết quả review từ subagent.',
    'Đang chạy bộ test cho cả 4 repo.',
    JSON.stringify(
      {
        summary: 'Đã kiểm chứng xong.',
        reply: 'Kết quả ok.\n\n```bash\nsudo bash ./scripts/release.sh\n```',
        status: 'blocked',
        verifyStatus: 'PASS',
        touchedFiles: ['src/adapters/agy-cli-adapter.ts'],
        commands: ['npm test'],
        actions: ['Verified'],
        lessons: [
          {
            title: 'Sample lesson',
            content: 'Root cause: x. Fix: y.',
            tags: ['ops'],
            verified: true,
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n');
  const embeddedRunner = new FakeRunner(async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS', response: embeddedRaw },
    }),
    stderr: '',
  }));
  const embeddedAdapter = new AgyCliAdapter({ bin: 'agy', runner: embeddedRunner, preflightUsage: false });
  const embeddedRes = await embeddedAdapter.execute({
    runId: 'run_embedded_raw',
    prompt: 'check',
    cwd: process.cwd(),
    allowPlainTextChatFallback: true,
  });
  assert.equal(embeddedRes.handoff.status, 'blocked');
  assert.equal(embeddedRes.handoff.verifyStatus, 'PASS');
  assert.equal(embeddedRes.handoff.summary, 'Đã kiểm chứng xong.');
  assert.match(embeddedRes.handoff.reply ?? '', /```bash\nsudo bash/);
  assert.doesNotMatch(embeddedRes.handoff.reply ?? '', /"touchedFiles"/);
  assert.equal(embeddedRes.handoff.lessons?.length, 1);

  // Strict mode (allowPlainTextChatFallback=false) must also extract unfenced JSON after leading prose.
  const strictEmbeddedRes = await embeddedAdapter.execute({
    runId: 'run_embedded_strict',
    prompt: 'check',
    cwd: process.cwd(),
  });
  assert.equal(strictEmbeddedRes.handoff.status, 'blocked');
  assert.equal(strictEmbeddedRes.handoff.verifyStatus, 'PASS');
  assert.equal(strictEmbeddedRes.handoff.summary, 'Đã kiểm chứng xong.');
});

test('C3: schema migration upgrades legacy projects CHECK constraint to accept-edits & default_tier', () => {
  const root = makeTempDir('ca-c3-mig-');
  const dbPath = path.join(root, 'legacy.sqlite');
  try {
    const store1 = new AssistantStore({ dbPath });
    const proj = store1.upsertProject({
      name: 'Legacy',
      discordChannelId: '500000000000000001',
      workdir: root,
      defaultMode: 'plan',
    });
    assert.equal(proj.defaultTier, 'medium');
    const updated = store1.updateProjectSettings(proj.id, {
      defaultMode: 'accept-edits',
      defaultTier: 'high',
    });
    assert.equal(updated?.defaultMode, 'accept-edits');
    assert.equal(updated?.defaultTier, 'high');
    store1.close();

    const store2 = new AssistantStore({ dbPath });
    const reloaded = store2.getProject(proj.id);
    assert.equal(reloaded?.defaultMode, 'accept-edits');
    assert.equal(reloaded?.defaultTier, 'high');
    assert.equal(store2.isTrackedChannelOrThread('500000000000000001'), true);
    assert.equal(store2.isTrackedChannelOrThread('999999999999999999'), false);
    store2.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('C3: daemon posts full Markdown replies to thread, injects assistant context & memory, defaults /bind to turbo, and handles new slash commands', async () => {
  const root = makeTempDir('ca-c3-daemon-');
  const workspace = path.join(root, 'workspace');
  const assistantHomeDir = path.join(root, '.the-assistant');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(assistantHomeDir, 'skills', 'demo-skill'), { recursive: true });
  fs.writeFileSync(path.join(assistantHomeDir, 'SOUL.md'), 'Assistant persona test.', 'utf8');
  fs.writeFileSync(
    path.join(assistantHomeDir, 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill description.\n---\nBody',
    'utf8',
  );

  const sentMessages: Array<{ channelId: string; body: Record<string, unknown> }> = [];
  const capturedTasks: WorkerTaskInput[] = [];
  let recordedLessonsCount = 0;

  const fakeCoreAdapter = {
    name: 'the-core-cli',
    async route(tier: string) {
      return { ok: true, groupId: 'test-group', driver: 'agy', effectiveTier: tier };
    },
    async fetchHandoff() {
      return {
        ok: true,
        generatedAt: new Date().toISOString(),
        projectRoot: workspace,
        git: { branch: 'main', headShort: 'abc1234', dirtyCount: 0, clean: true },
        routing: {
          configPath: 'routing.local.json',
          schemaVersion: 3,
          configVersion: 1,
          decision: { effectiveTier: 'medium', groupId: 'test-group', modelId: '', provider: 'agy-cli' },
        },
        memory: { totalCount: 1, query: 'check', strategy: 'fts5', hits: [] },
        skills: { loadedCount: 1, blockedCount: 0, loaded: [] },
        compactText: 'VERIFIED_MEMORY_SNIPPET: keep edits surgical.',
      };
    },
    async recordLearning() {
      recordedLessonsCount++;
      return { ok: true };
    },
  } as unknown as CoreCliAdapter;

  const fakeWorker: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      capturedTasks.push(task);
      task.onProgress?.('Reading workspace files...');
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 12,
        conversationId: 'conv_assistant_99',
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Checked demo-shop repo cleanly.',
          reply: '## Kết quả kiểm tra\n- Nhánh: `main`\n- Trạng thái: **OK**',
          touchedFiles: [],
          commands: ['git status'],
          actions: [{ kind: 'read', target: 'README.md' }],
          lessons: [
            {
              title: 'Sample lesson',
              content: 'Always verify after editing.',
              tags: ['test'],
              verified: true,
            },
          ],
          verifyStatus: 'SKIPPED',
          done: true,
        },
      };
    },
  };

  const runtime = createDaemonRuntime({
    discordConfig: makeDiscordConfig(),
    dbPath: path.join(root, 'assistant.sqlite'),
    logDir: path.join(root, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: { timeoutMs: 60_000, sweepIntervalMs: 30_000, timeoutSec: 60, sweepIntervalSec: 30 },
    workdirPolicy: { defaultWorkdir: workspace, allowedWorkdirs: [workspace], allowedRoots: [workspace] },
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    coreAdapter: fakeCoreAdapter,
    contextOptions: {
      soulPath: path.join(assistantHomeDir, 'SOUL.md'),
      dynamicSkillsDir: path.join(assistantHomeDir, 'skills'),
      geminiConfigDir: path.join(root, '.gemini', 'config'),
      defaultBoundMode: 'turbo',
    },
    adapterOverrides: { agy: fakeWorker },
    fetchImpl: async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.endsWith('/threads') && method === 'POST') {
        return {
          ok: true,
          status: 201,
          async json() { return { id: '700000000000000001', parent_id: '600000000000000001', name: 'check demo-shop', type: 11 }; },
          async text() { return ''; },
        };
      }
      if (u.endsWith('/messages') && method === 'POST') {
        const match = u.match(/\/channels\/([^/]+)\/messages$/);
        sentMessages.push({ channelId: match?.[1] ?? '', body: JSON.parse(String(init?.body)) });
        return {
          ok: true,
          status: 200,
          async json() { return { id: `msg_${sentMessages.length}`, channel_id: match?.[1] ?? '' }; },
          async text() { return ''; },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() { return {}; },
        async text() { return ''; },
      };
    },
  });

  try {
    runtime.taskQueue.start();

    // 1. /bind defaults to turbo mode.
    const bindRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'bind',
      options: { name: 'demo-shop', workdir: workspace },
      guildId: '400000000000000001',
      channelId: '600000000000000001',
      userId: '200000000000000001',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: '300000000000000001',
    });
    assert.match(bindRes.content, /default_mode=`turbo`/);

    // 2. /skills lists demo-skill
    const skillsRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'skills',
      options: {},
      guildId: '400000000000000001',
      channelId: '600000000000000001',
      userId: '200000000000000001',
      interactionId: 'i2',
      interactionToken: 't2',
      applicationId: '300000000000000001',
    });
    assert.match(skillsRes.content, /demo-skill/);

    // 3. Message in bound channel creates thread, runs in turbo mode with assistant context, and posts Markdown reply!
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm1',
      channelId: '600000000000000001',
      guildId: '400000000000000001',
      authorId: '200000000000000001',
      content: 'check demo-shop',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(capturedTasks.length, 1);
    assert.equal(capturedTasks[0].mode, 'turbo');
    assert.equal(capturedTasks[0].allowEdits, true);
    assert.match(capturedTasks[0].prompt, /\[ASSISTANT_CONTEXT\]/);
    assert.match(capturedTasks[0].prompt, /Assistant persona test\./);
    assert.match(capturedTasks[0].prompt, /VERIFIED_MEMORY_SNIPPET/);
    assert.equal(recordedLessonsCount, 1);

    const threadReply = sentMessages.find(
      (m) => m.channelId === '700000000000000001' && typeof m.body.content === 'string',
    );
    assert.ok(threadReply, 'Expected conversational Markdown reply posted in Discord thread');
    assert.match(String(threadReply.body.content), /Kết quả kiểm tra/);

    // 4. /mode, /busy, /tier, /kanban, /new slash commands work on bound project/thread.
    const modeRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'mode',
      options: { mode: 'plan' },
      guildId: '400000000000000001',
      channelId: '700000000000000001',
      userId: '200000000000000001',
      interactionId: 'i3',
      interactionToken: 't3',
      applicationId: '300000000000000001',
    });
    assert.match(modeRes.content, /`plan`/);

    const busyRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'busy',
      options: { mode: 'steer' },
      guildId: '400000000000000001',
      channelId: '600000000000000001',
      userId: '200000000000000001',
      interactionId: 'i4',
      interactionToken: 't4',
      applicationId: '300000000000000001',
    });
    assert.match(busyRes.content, /`steer`/);

    const tierRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'tier',
      options: { tier: 'high' },
      guildId: '400000000000000001',
      channelId: '600000000000000001',
      userId: '200000000000000001',
      interactionId: 'i5',
      interactionToken: 't5',
      applicationId: '300000000000000001',
    });
    assert.match(tierRes.content, /`high`/);

    const kanbanRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'kanban',
      options: {},
      guildId: '400000000000000001',
      channelId: '600000000000000001',
      userId: '200000000000000001',
      interactionId: 'i6',
      interactionToken: 't6',
      applicationId: '300000000000000001',
    });
    assert.equal(kanbanRes.content, '');
    assert.equal(kanbanRes.embeds?.length, 1);
    const kanbanFields = (kanbanRes.embeds![0] as { fields: Array<{ name: string }> }).fields;
    assert.ok(kanbanFields.some((f) => /DONE/i.test(f.name)));

    assert.equal(runtime.store.getThread('700000000000000001')?.conversationId, 'conv_assistant_99');
    const newRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'new',
      options: {},
      guildId: '400000000000000001',
      channelId: '700000000000000001',
      userId: '200000000000000001',
      interactionId: 'i7',
      interactionToken: 't7',
      applicationId: '300000000000000001',
    });
    assert.match(newRes.content, /reset/i);
    assert.equal(runtime.store.getThread('700000000000000001')?.conversationId, null);

    // 5. PolicyGate STILL blocks destructive commands / secret reads even in turbo mode.
    const gate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const dangerous = gate.evaluate({
      handoff: {
        schemaVersion: 1,
        source: 'agy-cli',
        status: 'ok',
        summary: 'Ran rm -rf /tmp/foo',
        touchedFiles: ['.env'],
        commands: ['rm -rf /tmp/foo'],
        actions: [],
        verifyStatus: 'PASS',
      },
      consecutiveErrors: 0,
    });
    assert.equal(dangerous.decision, 'HITL_REQUIRED');
    assert.equal(dangerous.riskLevel, 'HIGH');
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
