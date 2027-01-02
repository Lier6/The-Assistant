import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CoreCliAdapter, WorkerTaskInput } from '../src/adapters/index.ts';
import { buildSkillProposalCardPayload, parseProposalCustomId } from '../src/discord/cards.ts';
import {
  auditSkills,
  discoverDynamicSkills,
  formatAssistantContextBlock,
  formatSkillAudit,
  formatSkillsSection,
  installApprovedSkill,
  isProjectSkill,
} from '../src/context/index.ts';
import { TheAssistantOrchestrator, createDaemonRuntime, parseHitlSchedulerConfig } from '../src/orchestrator/index.ts';
import {
  projectMemoryScope,
  resolveCandidateOrigin,
  resolveRunOrigin,
  resolveTaskProject,
} from '../src/orchestrator/project-origin.ts';
import { SkillProposals } from '../src/orchestrator/skill-proposals.ts';
import { PolicyGate, loadWorkdirPolicy, loadWorktreePolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const WEBSHOP_FORUM = '500000000000000001';
const WEATHER_FORUM = '500000000000000002';
const SKILL_FORUM = '500000000000000009';
const WORKTREE_NAME = 't-1587165062446063-1e0d';

function skillMd(slug: string, description = `Ghi chú ${slug}.`, body = '- Chạy test trước khi báo xong.'): string {
  return `---\nname: "${slug}"\ndescription: "${description}"\n---\n\n## Quy tắc\n${body}\n`;
}

function writeSkill(root: string, slug: string, content = skillMd(slug)): void {
  fs.mkdirSync(path.join(root, slug), { recursive: true });
  fs.writeFileSync(path.join(root, slug, 'SKILL.md'), content);
}

function setup(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-projskill-')));
  const ws = path.join(dir, 'ws');
  const skillsDir = path.join(dir, 'data', 'skills');
  const geminiConfigDir = path.join(dir, 'gemini');
  for (const d of [path.join(ws, 'webshop'), path.join(ws, 'weather'), skillsDir, geminiConfigDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // Keywords that used to make weather "match" skills learned elsewhere.
  fs.writeFileSync(path.join(ws, 'weather', 'package.json'), JSON.stringify({ name: 'weather', dependencies: { nodejs: '1' } }));
  const store = new AssistantStore({ dbPath: path.join(dir, 'db.sqlite') });
  const webshop = store.upsertProject({ name: 'webshop', discordChannelId: WEBSHOP_FORUM, workdir: path.join(ws, 'webshop') });
  const weather = store.upsertProject({ name: 'weather', discordChannelId: WEATHER_FORUM, workdir: path.join(ws, 'weather') });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, ws, skillsDir, geminiConfigDir, store, webshop, weather };
}

function addWorktree(s: ReturnType<typeof setup>): string {
  const worktreePath = path.join(s.ws, '.worktrees', 'webshop', WORKTREE_NAME);
  s.store.createWorktree({
    projectId: s.webshop.id,
    repoWorkdir: s.webshop.workdir,
    worktreePath,
    branchName: 'cloud/webshop/t-1',
    baseSha: 'abc',
  });
  return worktreePath;
}

function candidate(overrides: Record<string, unknown> = {}) {
  const slug = (overrides.slug as string | undefined) ?? 'webshop-nodejs-patterns';
  return {
    slug,
    title: 'Nodejs Patterns',
    topicTag: 'nodejs',
    tags: ['nodejs'],
    description: 'Mẫu Nodejs từ 2 bài học.',
    status: 'pending',
    fingerprint: 'fp-1',
    sourceLessonIds: ['l1', 'l2'],
    lessonCount: 2,
    checklist: { passed: true, issues: [] },
    skillMarkdown: skillMd(slug),
    ...overrides,
  };
}

function makeProposals(
  s: ReturnType<typeof setup>,
  candidates: unknown[],
  opts: { projectChannelType?: number; failChannels?: string[] } = {},
) {
  const posts: Array<{ channelId: string; forum: boolean; card: any }> = [];
  const edits: any[] = [];
  const coreCalls: Array<{ action: string; slug: string }> = [];
  const post = (channelId: string, forum: boolean, card: unknown): void => {
    if (opts.failChannels?.includes(channelId)) throw new Error('missing access');
    posts.push({ channelId, forum, card });
  };
  const proposals = new SkillProposals({
    store: s.store,
    engine: {} as never,
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: s.ws }),
    notifier: {
      async createForumPost(channelId: string, name: string, card: unknown) {
        post(channelId, true, card);
        return { threadId: `th_${posts.length}`, parentId: channelId, messageId: `m_${posts.length}`, name };
      },
      async sendMessageToChannel(channelId: string, card: unknown) {
        post(channelId, false, card);
        return { channelId, messageId: `m_${posts.length}` };
      },
      async editChannelMessage(_c: string, _m: string, card: unknown) {
        edits.push(card);
        return true;
      },
      async getChannelInfo(id: string) {
        return { id, type: opts.projectChannelType ?? 15 };
      },
    } as never,
    coreAdapter: {
      proposeSkillCandidates: async () => ({ ok: true, evaluatedLessons: 2, skipped: [], candidates }),
      approveSkillCandidate: async (i: { slug: string }) => {
        coreCalls.push({ action: 'approve', slug: i.slug });
        return { promotedLessonIds: ['l1', 'l2'] };
      },
      rejectSkillCandidate: async (i: { slug: string }) => {
        coreCalls.push({ action: 'reject', slug: i.slug });
        return {};
      },
    } as unknown as CoreCliAdapter,
    contextOptions: {
      dynamicSkillsDir: s.skillsDir,
      geminiConfigDir: s.geminiConfigDir,
      autoLearning: { skillForumChannelId: SKILL_FORUM },
    },
    nowFn: () => Date.now(),
    onLog: () => {},
    kick: () => {},
    trackBackgroundLearning: (fn) => fn(),
  });
  const stage = () => proposals.stageAndNotifySkillCandidates({ source: 'test', useSkillForum: true });
  const pending = () => s.store.listProposals({ status: 'pending', kind: 'skill_candidate' });
  return { proposals, posts, edits, coreCalls, stage, pending };
}

// --- 1. Shared + per-project loading

test('Skills: a task loads shared skills plus only its own project skills', (t) => {
  const s = setup(t);
  writeSkill(s.skillsDir, 'shared-one');
  writeSkill(path.join(s.webshop.workdir, 'skills'), 'repo-only');
  const installed = installApprovedSkill({
    slug: 'bot-only', content: skillMd('bot-only'), projectId: s.webshop.id, skillsDir: s.skillsDir,
  });
  assert.equal(installed.filePath, path.join(s.dir, 'data', 'project-skills', s.webshop.id, 'bot-only', 'SKILL.md'));
  assert.ok(!installed.filePath.startsWith(s.ws), 'installed outside every repo');

  const discover = (project: typeof s.webshop | null, env = {}) =>
    discoverDynamicSkills({ project, dynamicSkillsDir: s.skillsDir, geminiConfigDir: s.geminiConfigDir, homeDir: s.dir, env })
      .map((e) => `${e.source}:${e.slug}`);
  assert.deepEqual(discover(s.webshop), ['project:bot-only', 'repo:repo-only', 'dynamic:shared-one']);
  assert.deepEqual(discover(s.weather), ['dynamic:shared-one']);
  assert.deepEqual(discover(null), ['dynamic:shared-one']);
  // The allowlist is about shared skills; the denylist still wins everywhere.
  assert.deepEqual(
    discover(s.webshop, { THE_ASSISTANT_ALLOWED_SKILLS: 'other', THE_ASSISTANT_DISABLED_SKILLS: 'repo-only' }),
    ['project:bot-only', 'dynamic:shared-one'],
  );
});

test('Skills: project skills win over a shared one, bad ids and escaping symlinks load nothing', (t) => {
  const s = setup(t);
  writeSkill(s.skillsDir, 'same-name');
  writeSkill(path.join(s.webshop.workdir, 'skills'), 'same-name');
  const base = { dynamicSkillsDir: s.skillsDir, geminiConfigDir: s.geminiConfigDir, homeDir: s.dir, env: {} };
  assert.deepEqual(discoverDynamicSkills({ ...base, project: s.webshop }).map((e) => e.source), ['repo']);
  assert.equal(discoverDynamicSkills({ ...base, project: s.webshop, includeShadowed: true }).length, 2);

  const outside = path.join(s.dir, 'outside');
  writeSkill(outside, 'leaked');
  fs.symlinkSync(outside, path.join(s.weather.workdir, 'skills'));
  assert.deepEqual(discoverDynamicSkills({ ...base, project: s.weather }).map((e) => e.slug), ['same-name']);
  assert.throws(() => installApprovedSkill({
    slug: 'x-skill', content: skillMd('x-skill'), projectId: '../x', skillsDir: s.skillsDir,
  }), /Invalid project id/);
});

// --- 2. Project comes from where the task ran

test('Origin: a worktree run belongs to its project and never uses the worktree folder name', (t) => {
  const s = setup(t);
  const worktreePath = addWorktree(s);
  const byCwd = resolveRunOrigin(s.store, 'run-without-task', path.join(worktreePath, 'packages', 'api'));
  assert.equal(byCwd.project?.id, s.webshop.id);
  assert.equal(byCwd.scope, 'project:webshop');

  // Run from another project's channel with an explicit folder: the folder decides.
  const task = s.store.enqueueTask({
    prompt: 'x', workdir: s.webshop.workdir, source: 'discord', requestedBy: 'u', channelId: WEATHER_FORUM,
  });
  assert.equal(resolveTaskProject(s.store, task)?.id, s.webshop.id);
});

test('Origin: subdirectories, nested projects, sibling prefixes, and worktrees inside parent projects resolve accurately', (t) => {
  const s = setup(t);
  const subApi = path.join(s.webshop.workdir, 'packages', 'api');
  const subApiSrc = path.join(subApi, 'src');
  const sibling = path.join(s.ws, 'webshop-extra');
  fs.mkdirSync(subApiSrc, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });

  // Subdirectory of webshop run from weather's channel still resolves to webshop.
  const subTask = s.store.enqueueTask({
    prompt: 'x', workdir: subApi, source: 'discord', requestedBy: 'u', channelId: WEATHER_FORUM,
  });
  assert.equal(resolveTaskProject(s.store, subTask)?.id, s.webshop.id);
  const run = s.store.createRun({ taskTitle: 'sub-run', workerName: 'agy-cli' });
  s.store.updateTaskMetadata(subTask.id, { runId: run.id });
  assert.equal(resolveRunOrigin(s.store, run.id, subApi).project?.id, s.webshop.id);

  // Sibling folder with shared prefix does not match webshop; falls back to channel project.
  const siblingTask = s.store.enqueueTask({
    prompt: 'x', workdir: sibling, source: 'discord', requestedBy: 'u', channelId: WEATHER_FORUM,
  });
  assert.equal(resolveTaskProject(s.store, siblingTask)?.id, s.weather.id);

  // Nested project wins over parent project even when called from parent's channel.
  const apiProject = s.store.upsertProject({
    name: 'webshop-api', discordChannelId: '500000000000000003', workdir: subApi,
  });
  const nestedTask = s.store.enqueueTask({
    prompt: 'x', workdir: subApiSrc, source: 'discord', requestedBy: 'u', channelId: WEBSHOP_FORUM,
  });
  assert.equal(resolveTaskProject(s.store, nestedTask)?.id, apiProject.id);

  // Worktree under a parent workspace project still resolves to its own repo/project.
  const worktreePath = addWorktree(s);
  s.store.upsertProject({
    name: 'workspace-root', discordChannelId: '500000000000000004', workdir: s.ws,
  });
  const wtTask = s.store.enqueueTask({
    prompt: 'x', workdir: path.join(worktreePath, 'packages', 'api'), source: 'discord', requestedBy: 'u', channelId: WEATHER_FORUM,
  });
  assert.equal(resolveTaskProject(s.store, wtTask)?.id, s.webshop.id);
});

test('Origin: worker cannot claim another project scope when no projectId is bound', async (t) => {
  const s = setup(t);
  const recorded: Array<{ title: string; scope?: string }> = [];
  const orch = new TheAssistantOrchestrator({
    store: s.store,
    policyGate: new PolicyGate(),
    hitlNotifier: {
      sendApprovalCard: async () => ({ messageId: 'm1', channelId: 'c1' }),
      editApprovalCard: async () => {},
      sendNotification: async () => {},
    } as never,
    coreAdapter: {
      recordLearning: async (input: { title: string; scope?: string }) => {
        recorded.push({ title: input.title, scope: input.scope });
        return { ok: true, saved: true, entry: { id: `l_${recorded.length}` } };
      },
    } as unknown as CoreCliAdapter,
  });

  const run1 = s.store.createRun({ taskTitle: 'unbound with scope', workerName: 'agy-cli' });
  await orch.recordSessionLessons(run1.id, [
    { title: 'Scratch lesson', content: 'Keep local scratch note.', verified: true, scope: 'project:weather' },
    { title: 'Global lesson', content: 'Applies everywhere.', verified: true, scope: 'GLOBAL' },
  ] as never, { projectScope: 'project:scratch', projectId: s.webshop.id });
  assert.deepEqual([...s.store.getLessonProjects(['l_1', 'l_2']).keys()], ['l_1'], 'a shared lesson belongs to no project');

  const run3 = s.store.createRun({ taskTitle: 'unverified global', workerName: 'agy-cli' });
  await orch.recordSessionLessons(run3.id, [
    { title: 'Guess', content: 'Maybe true everywhere.', verified: false, scope: 'global' },
  ] as never, { projectScope: 'project:scratch' });

  const run2 = s.store.createRun({ taskTitle: 'unbound no scope', workerName: 'agy-cli' });
  await orch.recordSessionLessons(run2.id, [
    { title: 'Unscoped lesson', content: 'Cannot spoof weather.', verified: true, scope: 'project:weather' },
  ] as never, {});

  assert.deepEqual(recorded, [
    { title: 'Scratch lesson', scope: 'project:scratch' },
    { title: 'Global lesson', scope: 'global' },
    { title: 'Guess', scope: 'project:scratch' },
    { title: 'Unscoped lesson', scope: undefined },
  ]);
  assert.equal(resolveCandidateOrigin(s.store, { scope: 'project:scratch' }).project, null);
});

test('Origin: candidates resolve by recorded lessons or exact scope, and stay unknown when unclear', (t) => {
  const s = setup(t);
  addWorktree(s);
  const origin = (c: { scope?: string; sourceLessonIds?: string[] }) => resolveCandidateOrigin(s.store, c);

  const legacy = origin({ scope: `project:${WORKTREE_NAME}` });
  assert.equal(legacy.project?.id, s.webshop.id);
  assert.deepEqual(legacy.worktreeScope, { from: WORKTREE_NAME, to: 'webshop' });
  assert.equal(origin({ scope: projectMemoryScope(s.weather) }).project?.id, s.weather.id);

  s.store.setLessonProject('l1', s.webshop.id);
  s.store.setLessonProject('l2', s.webshop.id);
  s.store.setLessonProject('l3', s.weather.id);
  assert.equal(origin({ sourceLessonIds: ['l1', 'l2'] }).project?.id, s.webshop.id);
  assert.equal(origin({ sourceLessonIds: ['l1', 'l3'] }).project, null, 'lessons from two projects');
  assert.equal(origin({ sourceLessonIds: ['l1', 'unknown'] }).project, null, 'one lesson without a record');
  assert.equal(origin({ scope: 'project:weather', sourceLessonIds: ['l1'] }).project, null, 'scope and record disagree');
  assert.equal(origin({ scope: 'project:nodejs' }).project, null);
  assert.equal(origin({}).project, null);
});

test('Origin end-to-end: a task in a real git worktree saves its lesson under the project', async (t) => {
  const s = setup(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', s.webshop.workdir, ...args], { stdio: 'pipe' });
  writeSkill(path.join(s.webshop.workdir, 'skills'), 'repo-only');
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');

  const seen: WorkerTaskInput[] = [];
  const recorded: any[] = [];
  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: s.ws });
  const runtime = createDaemonRuntime({
    discordConfig: {
      botToken: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
      channelId: '100000000000000001',
      allowedUserIds: new Set(['200000000000000001']),
      apiBaseUrl: 'http://127.0.0.1:9/api',
      gatewayUrl: 'ws://127.0.0.1:9',
      slashCommandsEnabled: false,
    } as never,
    dbPath: path.join(s.dir, 'db.sqlite'),
    logDir: path.join(s.dir, 'logs'),
    maxConsecutiveErrors: 3,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy,
    worktreePolicy: loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_ROOT: path.join(s.ws, '.worktrees') }, workdirPolicy),
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    contextOptions: { dynamicSkillsDir: s.skillsDir, geminiConfigDir: s.geminiConfigDir },
    coreAdapter: {
      fetchHandoff: async () => ({ compactText: '' }),
      route: async () => ({
        ok: true, effectiveTier: 'medium', groupId: 'heavy-medium', modelId: 'heavy-medium', provider: 'agy-cli', configVersion: 1,
      }),
      listSkillCandidates: async () => ({
        candidates: [{ slug: 'old-shared', scope: `project:${path.basename(seen[0]!.cwd!)}` }],
      }),
      approveSkillCandidate: async () => ({ promotedLessonIds: [] }),
      recordLearning: async (input: unknown) => {
        recorded.push(input);
        return { ok: true, saved: true, entry: { id: 'lesson-wt' } };
      },
    } as unknown as CoreCliAdapter,
    adapterOverrides: {
      agy: {
        name: 'agy-cli',
        async execute(task) {
          seen.push(task);
          return {
            adapter: 'agy-cli', exitCode: 0, durationMs: 1,
            handoff: {
              schemaVersion: 1, source: 'agy-cli', status: 'ok', summary: 'ok',
              touchedFiles: [], commands: [], actions: [], verifyStatus: 'PASS',
              lessonProposals: [{
                title: 'Đóng tiến trình con trước khi xoá file',
                content: 'Đợi sự kiện close của tiến trình con rồi mới xoá file đang ghi dở.',
                tags: ['nodejs'], verified: true, scope: 'project:weather',
              }],
            },
          };
        },
      },
    },
    webSocketFactory: () => ({ readyState: 1, send() {}, close() {}, addEventListener() {}, removeEventListener() {} }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: 'm' }), text: async () => '' }),
  });
  runtime.start();
  try {
    const task = runtime.taskQueue.enqueueFromCommand({
      prompt: 'sửa lỗi tải file', workdir: s.webshop.workdir, mode: 'turbo', isolation: 'worktree',
      source: 'test', requestedBy: 'u',
    });
    await runtime.taskQueue.waitForIdle();
    const done = runtime.store.getTask(task.id)!;
    assert.equal(done.status, 'completed', done.lastError ?? '');
    assert.ok(seen[0]!.cwd!.includes(`${path.sep}.worktrees${path.sep}`), `ran in a worktree: ${seen[0]!.cwd}`);
    assert.match(seen[0]!.contextBlock ?? '', /repo-only/);
    assert.equal(recorded[0].scope, 'project:webshop', 'the worker cannot file it under another project');
    assert.equal(runtime.store.getLessonProjects(['lesson-wt']).get('lesson-wt'), s.webshop.id);
    assert.equal(git('status', '--porcelain').toString(), '', 'repo stays clean');

    const slash = (options: Record<string, string>) => runtime.taskQueue.handleSlashCommand({
      commandName: 'skills', options, guildId: 'g', channelId: WEBSHOP_FORUM, userId: 'u',
      interactionId: 'i', interactionToken: 't', applicationId: 'a',
    } as never);
    writeSkill(s.skillsDir, 'old-shared');
    const audit = await slash({ action: 'audit' });
    assert.match(audit.content, /`old-shared`: nên về project webshop/);
    assert.equal(audit.ephemeral, true);
    assert.ok(fs.existsSync(path.join(s.skillsDir, 'old-shared', 'SKILL.md')));
    assert.match((await slash({ action: 'list' })).content, /`repo-only` \*\(riêng webshop\)\*/);

    // The same choice is reachable from the buttons and from `/skills decide scope:shared`.
    const propose = (slug: string) => runtime.store.createProposal({
      kind: 'skill_candidate', title: slug, source: 'test',
      payload: { slug, skillMarkdown: skillMd(slug), project: { id: s.webshop.id, name: 'webshop' } },
    });
    const click = (slug: string, action: 'approve' | 'approve_shared') => runtime.taskQueue.handleProposalDecision({
      proposalId: propose(slug).id, action, channelId: WEBSHOP_FORUM, userId: 'u', interactionId: 'i', interactionToken: 't',
    });
    assert.equal((await click('btn-project', 'approve')).accepted, true);
    assert.equal((await click('btn-shared', 'approve_shared')).accepted, true);
    propose('cmd-shared');
    await slash({ action: 'approve', target: 'cmd-shared', scope: 'shared' });
    assert.deepEqual(fs.readdirSync(s.skillsDir).sort(), ['btn-shared', 'cmd-shared', 'old-shared']);
    assert.deepEqual(fs.readdirSync(path.join(s.dir, 'data', 'project-skills', s.webshop.id)), ['btn-project']);
    assert.doesNotMatch((await slash({ action: 'audit' })).content, /btn-shared|cmd-shared/, 'shared on purpose');
  } finally {
    await runtime.stop();
  }
});

// --- 3. Cards and installs

test('Proposal: the prop_54880022 case goes to webshop, is renamed, and installs for webshop only', async (t) => {
  const s = setup(t);
  addWorktree(s);
  const coreSlug = `${WORKTREE_NAME}-nodejs-patterns`;
  const h = makeProposals(s, [candidate({ slug: coreSlug, scope: `project:${WORKTREE_NAME}` })]);
  const res = await h.stage();
  assert.deepEqual(res.postedChannelIds, [WEBSHOP_FORUM]);
  assert.deepEqual(h.posts.map((p) => [p.channelId, p.forum]), [[WEBSHOP_FORUM, true]]);

  const prop = h.pending()[0]!;
  assert.equal(prop.title, 'webshop-nodejs-patterns');
  const text = JSON.stringify(h.posts[0]!.card);
  assert.doesNotMatch(text, /weather|t-1587165062446063/);
  const rows = h.posts[0]!.card.components;
  assert.equal(rows[0].components[1].label, 'Cài cho project này');
  assert.equal(parseProposalCustomId(rows[0].components[1].custom_id)?.action, 'approve');
  assert.equal(parseProposalCustomId(rows[1].components[0].custom_id)?.action, 'approve_shared');

  const outcome = await h.proposals.installSkillProposal(prop, 'u1');
  assert.equal(outcome.accepted, true, outcome.reason);
  assert.match(outcome.reason ?? '', /project \*\*webshop\*\*/);
  assert.ok(fs.existsSync(path.join(s.dir, 'data', 'project-skills', s.webshop.id, 'webshop-nodejs-patterns', 'SKILL.md')));
  assert.deepEqual(fs.readdirSync(s.skillsDir), []);
  assert.deepEqual(h.coreCalls, [{ action: 'approve', slug: coreSlug }], 'core still knows it by the original slug');
});

test('Proposal: installing for every project is a separate choice', async (t) => {
  const s = setup(t);
  const h = makeProposals(s, [candidate({ scope: 'project:webshop' })]);
  await h.stage();
  const outcome = await h.proposals.installSkillProposal(h.pending()[0]!, 'u1', { shared: true });
  assert.equal(outcome.accepted, true, outcome.reason);
  assert.deepEqual(fs.readdirSync(s.skillsDir), ['webshop-nodejs-patterns']);
  assert.equal(fs.existsSync(path.join(s.dir, 'data', 'project-skills')), false);
});

test('Proposal: unknown project goes to the skill Forum and only offers a shared install', async (t) => {
  const s = setup(t);
  const h = makeProposals(s, [candidate({ slug: 'nodejs-patterns' })]);
  const res = await h.stage();
  assert.deepEqual(res.postedChannelIds, [SKILL_FORUM]);
  const card = h.posts[0]!.card;
  assert.equal(card.components.length, 1);
  assert.equal(card.components[0].components[1].label, 'Cài chung');
  assert.doesNotMatch(JSON.stringify(card), /weather/, 'no keyword match with package.json');
});

test('Proposal: text channels get a message, and an unreachable project falls back to the skill Forum', async (t) => {
  const s = setup(t);
  const text = makeProposals(s, [candidate({ scope: 'project:webshop' })], { projectChannelType: 0 });
  await text.stage();
  assert.deepEqual(text.posts.map((p) => [p.channelId, p.forum]), [[WEBSHOP_FORUM, false]]);

  const broken = makeProposals(s, [candidate({ slug: 'webshop-b-patterns', scope: 'project:webshop' })], { failChannels: [WEBSHOP_FORUM] });
  const res = await broken.stage();
  assert.deepEqual(res.postedChannelIds, [SKILL_FORUM]);
  assert.equal(res.cardErrors, 0);
});

test('Proposal: a pending card from before this change is corrected in place, once', async (t) => {
  const s = setup(t);
  addWorktree(s);
  const coreSlug = `${WORKTREE_NAME}-nodejs-patterns`;
  const old = s.store.createProposal({
    kind: 'skill_candidate', title: coreSlug, source: 'test',
    payload: { slug: coreSlug, fingerprint: 'fp-1', skillMarkdown: skillMd(coreSlug) },
  });
  s.store.attachProposalDiscordMessage(old.id, SKILL_FORUM, 'm_old');
  const h = makeProposals(s, [candidate({ slug: coreSlug, scope: `project:${WORKTREE_NAME}` })]);
  const first = await h.stage();
  await h.stage();
  assert.equal(first.stagedCount, 0);
  assert.equal(h.posts.length, 0);
  assert.equal(h.edits.length, 1);
  const payload = s.store.getProposal(old.id)!.payload as any;
  assert.equal(payload.project.id, s.webshop.id);
  assert.equal(payload.slug, 'webshop-nodejs-patterns');
});

test('Proposal: a pending card takes a new description in place, and drops the review of the old text', async (t) => {
  const s = setup(t);
  await makeProposals(s, [candidate({ scope: 'project:webshop' })]).stage();
  const [prop] = s.store.listProposals({ status: 'pending', kind: 'skill_candidate' });
  s.store.updateProposalPayload(prop!.id, { ...(prop!.payload as object), aiReview: { verdict: 'old' }, reviewState: 'done' });

  const h = makeProposals(s, [candidate({ scope: 'project:webshop', description: 'Mô tả mới.', skillMarkdown: `${skillMd('webshop-nodejs-patterns')}\nmới` })]);
  const res = await h.stage();
  await h.stage();
  assert.equal(res.stagedCount, 0);
  assert.equal(h.posts.length, 0);
  assert.equal(h.edits.length, 1, 'edited once');
  const payload = h.pending()[0]!.payload as any;
  assert.equal(payload.description, 'Mô tả mới.');
  assert.match(payload.skillMarkdown, /mới$/);
  assert.equal(payload.aiReview, undefined);
});

test('Proposal: a removed project refuses the default install instead of guessing', async (t) => {
  const s = setup(t);
  const h = makeProposals(s, [candidate({ scope: 'project:webshop' })]);
  await h.stage();
  s.store.deleteProject(s.webshop.id);
  const outcome = await h.proposals.installSkillProposal(h.pending()[0]!, 'u1');
  assert.equal(outcome.accepted, false);
  assert.match(outcome.reason ?? '', /Cài chung/);
  assert.equal(h.pending().length, 1);
});

test('Proposal: a removed project refuses merge instead of falling back to AI target or channel', async (t) => {
  const s = setup(t);
  const h = makeProposals(s, [candidate({ scope: 'project:webshop' })]);
  await h.stage();
  const prop = h.pending()[0]!;
  s.store.updateProposalPayload(prop.id, {
    ...(prop.payload as Record<string, unknown>),
    aiReview: { targetProject: 'weather' },
  });
  s.store.deleteProject(s.webshop.id);
  const outcome = await h.proposals.mergeSkillProposalIntoProject(h.pending()[0]!, 'u1', WEATHER_FORUM);
  assert.equal(outcome.accepted, false);
  assert.match(outcome.reason ?? '', /webshop/);
  assert.equal(h.pending().length, 1);
  assert.equal(s.store.listTasks().length, 0);
  assert.equal(h.coreCalls.length, 0);
});

test('Card: partial installs also have a project and a shared button', () => {
  const card = buildSkillProposalCardPayload({
    proposalId: 'prop_1', projectName: 'webshop', slug: 'x', description: 'd', checklistPassed: true, previewMarkdown: '# x',
  }) as any;
  assert.deepEqual(
    card.components.flatMap((r: any) => r.components.map((b: any) => parseProposalCustomId(b.custom_id)?.action)),
    ['review', 'approve', 'partial', 'merge', 'reject', 'approve_shared', 'partial_shared'],
  );
  assert.equal(card.components[1].components[1].disabled, true);
});

// --- 4. Shorter prompt and the read-only audit

test('Prompt: skill lines carry no path and the folder is written once', (t) => {
  const s = setup(t);
  for (let i = 0; i < 8; i++) writeSkill(s.skillsDir, `shared-${i}`, skillMd(`shared-${i}`, 'Mô tả dài '.repeat(14).trim()));
  writeSkill(path.join(s.webshop.workdir, 'skills'), 'block-text',
    '---\nname: block-text\ndescription: |\n  Dòng một\n  dòng hai.\nlicense: MIT\n---\n\nbody\n');
  const skills = discoverDynamicSkills({
    project: s.webshop, dynamicSkillsDir: s.skillsDir, geminiConfigDir: s.geminiConfigDir, homeDir: s.dir, env: {},
  });
  const section = formatSkillsSection(skills, s.dir);
  const lines = section.split('\n');
  assert.equal(lines.filter((l) => l.includes('/data/skills')).length, 1);
  assert.ok(lines.includes('Shared (~/data/skills):'));
  assert.ok(lines.includes('- block-text: Dòng một dòng hai.'));
  assert.ok(lines.indexOf('- block-text: Dòng một dòng hai.') < lines.indexOf('Shared (~/data/skills):'), 'project first');
  assert.ok(lines.filter((l) => l.startsWith('- shared-')).every((l) => l.length <= 85));

  const oldLength = '### Available Skills Hub'.length + skills.reduce((n, e) => {
    const desc = e.description.length > 90 ? `${e.description.slice(0, 87)}...` : e.description;
    return n + `\n- ${e.slug}: ${desc} (${e.filePath})`.length;
  }, 0);
  assert.ok(section.length < oldLength * 0.75, `${section.length} vs ${oldLength}`);
  assert.ok(formatAssistantContextBlock({ skills }).includes('- shared-7'));
});

test('Prompt: skills only use the room other sections leave, project skills first', (t) => {
  const s = setup(t);
  for (let i = 0; i < 30; i++) writeSkill(s.skillsDir, `shared-${i}`, skillMd(`shared-${i}`, 'Mô tả dài '.repeat(8).trim()));
  writeSkill(path.join(s.webshop.workdir, 'skills'), 'own-skill', skillMd('own-skill', 'Mô tả riêng.'));
  const skills = discoverDynamicSkills({
    project: s.webshop, dynamicSkillsDir: s.skillsDir, geminiConfigDir: s.geminiConfigDir, homeDir: s.dir, env: {},
  });

  const compact = formatSkillsSection(skills, s.dir, 1200);
  assert.ok(compact.length <= 1200);
  assert.ok(compact.includes('- own-skill: Mô tả riêng.'), 'project description kept');
  assert.ok(compact.includes('- shared-0\n'), 'shared description dropped');
  assert.ok(!compact.includes('more skills'), 'every skill still listed');
  assert.match(formatSkillsSection(skills, s.dir, 300), /\+\d+ more skills/);
  assert.equal(formatSkillsSection(skills, s.dir, 50), '### Available Skills Hub: 31 via /skills');
  assert.match(formatSkillsSection(skills, s.dir, 80), /^### Available Skills Hub: 31 via \/skills\n- own-skill\n- shared-0/);
  assert.equal(formatSkillsSection(skills, s.dir, 20), '');

  const block = formatAssistantContextBlock({
    projectName: 'webshop', mode: 'turbo', tier: 'high',
    soul: 's'.repeat(3500), userProfile: 'u'.repeat(1400), personalMemory: 'm'.repeat(6050),
    skills, coreHandoffText: `${'h'.repeat(1788)}END_OF_CORE`,
  });
  assert.ok(block.length <= 13_400, `${block.length}`);
  assert.ok(block.endsWith('END_OF_CORE'), 'core lessons are not cut');
  assert.ok(block.includes('### Available Skills Hub'), 'the skill list is still there');
  assert.ok(block.includes('- own-skill'), 'with at least the project skill');
});

test('Audit: reports duplicates and misplaced skills with a reason and changes nothing', (t) => {
  const s = setup(t);
  const body = ['- Quy tắc số một đủ dài để so sánh.', '- Quy tắc số hai đủ dài để so sánh.', '- Quy tắc số ba đủ dài để so sánh.'].join('\n');
  writeSkill(s.skillsDir, 'copy-a', skillMd('copy-a', 'A', body));
  writeSkill(s.skillsDir, 'copy-b', skillMd('copy-b', 'B', body));
  writeSkill(s.skillsDir, 'learned-in-webshop');
  writeSkill(s.skillsDir, 'path-skill', skillMd('path-skill', 'P', `- Chạy ở \`${s.weather.workdir}/src\`.`));
  writeSkill(s.skillsDir, 'both-paths', skillMd('both-paths', 'P', `- ${s.weather.workdir}/a và ${s.webshop.workdir}/b`));
  writeSkill(s.skillsDir, 'nodejs-tips', skillMd('nodejs-tips', 'Mẹo nodejs cho weather'));
  writeSkill(s.skillsDir, 'same-name');
  writeSkill(path.join(s.webshop.workdir, 'skills'), 'same-name');
  const listing = () => fs.readdirSync(s.dir, { recursive: true }).map(String).filter((f) => f.endsWith('SKILL.md')).sort();
  const before = listing();

  const base = { dynamicSkillsDir: s.skillsDir, geminiConfigDir: s.geminiConfigDir, homeDir: s.dir, env: {}, includeShadowed: true };
  const findings = auditSkills({
    shared: discoverDynamicSkills(base),
    projects: [s.webshop, s.weather].map((p) => ({
      id: p.id, name: p.name, workdir: p.workdir,
      skills: discoverDynamicSkills({ ...base, project: p }).filter(isProjectSkill),
    })),
    origins: new Map([['learned-in-webshop', s.webshop.id]]),
  });
  assert.deepEqual(findings.map((f) => `${f.kind}:${f.slug}`), [
    'duplicate:same-name', 'duplicate:copy-a', 'move:learned-in-webshop', 'move:path-skill',
  ]);
  assert.match(findings[2]!.reason, /project webshop/);
  assert.match(findings[3]!.reason, /project weather/);
  const report = formatSkillAudit(findings, 9);
  assert.match(report, /Chỉ đọc/);
  assert.ok(formatSkillAudit(Array(200).fill(findings[0]!), 200).length < 2000);
  assert.deepEqual(listing(), before);
});
