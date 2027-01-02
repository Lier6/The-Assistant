import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CoreCliAdapter, type CommandRunner, type CoreRadarItem, type WorkerAdapter } from '../src/adapters/index.ts';
import { buildHotRepoProposalCardPayload, loadDiscordConfig, type FetchLike, type WebSocketLike } from '../src/discord/index.ts';
import {
  createDaemonRuntime,
  HotRepoRadarScheduler,
  parseHitlSchedulerConfig,
  parseRadarSchedulerConfig,
} from '../src/orchestrator/index.ts';
import {
  collectPrivateNames,
  isPrivateTerm,
  parseOwnerTopics,
  loadProjectRadarState,
  proposeProjectRadarProfile,
  selectProjectRadarPicks,
} from '../src/orchestrator/radar-projects.ts';
import { localizeRadarItems } from '../src/orchestrator/radar-localize.ts';
import { loadWorkdirPolicy } from '../src/policy/index.ts';

const ENV = {
  DISCORD_BOT_TOKEN: 'test-token-not-real-123456',
  DISCORD_APPLICATION_ID: '100000000000000001',
  DISCORD_GUILD_ID: '100000000000000002',
  DISCORD_CHANNEL_ID: '100000000000000003',
  DISCORD_ALLOWED_USER_IDS: '200000000000000001',
  DISCORD_SLASH_COMMANDS_ENABLED: 'true',
};
const USER = ENV.DISCORD_ALLOWED_USER_IDS;
const FORUM = '700000000000000001';
const TEXT = '700000000000000002';
const UNREADABLE = '700000000000000003';

class FakeSocket implements WebSocketLike {
  readyState = 1;
  addEventListener(): void {}
  removeEventListener(): void {}
  send(): void {}
  close(): void {}
}

function item(name: string, overrides: Partial<CoreRadarItem> = {}): CoreRadarItem {
  return {
    repoFullName: name,
    htmlUrl: `https://github.com/${name}`,
    description: 'SQLite helpers for a Discord bot',
    stars: 500,
    forks: 10,
    language: 'TypeScript',
    license: 'MIT',
    topics: ['sqlite', 'discord-bot'],
    pushedAt: '2026-12-20T00:00:00Z',
    matchedProfiles: ['t1'],
    score: 50,
    signals: [],
    whyItMatters: 'why',
    learnings: ['one'],
    suggestedSkillSlug: 'radar-x',
    fingerprint: name,
    safety: { passed: true, injectionFlags: [], secretFlags: [], warnings: [] },
    ...overrides,
  };
}

function writeProject(dir: string, pkgName: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: pkgName,
    keywords: [pkgName, 'sqlite'],
    dependencies: { '@secretcorp/internal-sdk': '1.0.0' },
  }));
  fs.writeFileSync(path.join(dir, 'README.md'), [
    `# ${pkgName}`,
    '## Storage',
    'SQLite database with FTS5. SQLite everywhere.',
    '## Bot',
    'A Discord bot in Node.js; Discord slash commands. secretcustomer data.',
  ].join('\n'));
}

test('profile proposal uses public vocabulary only and never private names', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-prop-'));
  const dir = path.join(tmp, 'zebrafolder');
  writeProject(dir, 'zebrapkg');
  const names = collectPrivateNames([{ name: 'Zebra Project', workdir: dir } as never]);
  const profile = proposeProjectRadarProfile(dir, names);
  assert.deepEqual(profile.topics.map((t) => [t.term, t.section]).slice(0, 2), [['sqlite', 'Storage'], ['discord-bot', 'Bot']]);
  assert.doesNotMatch(JSON.stringify([profile.topics.map((t) => t.term), profile.keywords]), /zebra|secret|internal/i);

  // A symlinked README must not be followed.
  fs.writeFileSync(path.join(tmp, 'outside.md'), 'redis redis redis');
  const linked = path.join(tmp, 'linked');
  fs.mkdirSync(linked);
  fs.symlinkSync(path.join(tmp, 'outside.md'), path.join(linked, 'README.md'));
  assert.equal(proposeProjectRadarProfile(linked, []).topics.length, 0);
});

test('selection keeps at most two related, safe, unseen repos', () => {
  const profile = {
    topics: [{ term: 'sqlite', section: 'Storage' }, { term: 'discord-bot', section: 'Bot' }],
    keywords: [],
    avoid: ['tutorial'],
  };
  const { picks, rejected } = selectProjectRadarPicks('p', profile, [
    item('a/seen'),
    item('a/unsafe', { safety: { passed: false, injectionFlags: ['x'], secretFlags: [], warnings: [] } }),
    item('a/avoid', { description: 'sqlite discord-bot tutorial' }),
    item('a/weak', { topics: ['sqlite'], description: 'db' }),
    item('a/one', { score: 3 }),
    item('a/two', { score: 2, language: 'PHP' }),
    item('a/three', { score: 1 }),
  ], new Set(['a/seen']));
  assert.deepEqual(picks.map((p) => p.repoFullName), ['a/one', 'a/two']);
  assert.match(picks[0].helps, /"Storage", "Bot" của p/);
  // a/three fits but missed the top two: it stays available for the next scan.
  assert.deepEqual(rejected, ['a/unsafe', 'a/avoid', 'a/weak']);
});

test('keywords match descriptions written with spaces, underscores or plurals', () => {
  const profile = {
    topics: ['discord-bot', 'ai-agent', '3d-printing'].map((term) => ({ term, section: 'S' })),
    keywords: [],
    avoid: ['awesome-list'],
  };
  const pick = (description: string) =>
    selectProjectRadarPicks('p', profile, [item('a/b', { description, topics: [] })], new Set()).picks[0]?.matchedProfiles;
  assert.deepEqual(pick('A Discord bot that runs AI agents'), ['discord-bot', 'ai-agent']);
  assert.deepEqual(pick('ai_agent for 3D printing'), ['ai-agent', '3d-printing']);
  assert.equal(pick('Discord bottle and an AI agenda'), undefined);
  assert.equal(pick('Awesome list: Discord bot, AI agent'), undefined);
});

test('topics describe the project, not the tools around it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-topics-'));
  fs.writeFileSync(path.join(dir, 'README.md'), [
    '# Hub for CAD and 3D printing',
    'Design with OpenSCAD, export STL.',
    '## Tools',
    'Node.js scripts and Python helpers, driven from the CLI. Run git checkout first.',
    '```bash', ...Array.from({ length: 12 }, () => 'node tools/run.mjs # nodejs redis'), '```',
    '## Chat',
    'Discuss in Discord Forum #hub. The bot posts to Discord.',
  ].join('\n'));
  const auto = proposeProjectRadarProfile(dir, ['3d']);
  assert.deepEqual(auto.topics.map((t) => t.term).sort(), ['3d-printing', 'cad', 'openscad']);
  assert.deepEqual([...auto.keywords].sort(), ['cli', 'nodejs', 'python']);

  const own = proposeProjectRadarProfile(dir, ['3d'], ['mesh', 'cad']);
  assert.deepEqual(own.topics, [{ term: 'mesh', section: '' }, { term: 'cad', section: '' }]);
  assert.ok(own.keywords.includes('openscad') && !own.keywords.includes('cad'));
  const { picks } = selectProjectRadarPicks('hub', own, [
    item('a/mesh', { description: 'mesh repair for openscad', topics: [] }),
    item('a/side', { description: 'python cli in nodejs', topics: [] }),
  ], new Set());
  assert.deepEqual(picks.map((p) => p.repoFullName), ['a/mesh']);
  assert.match(picks[0].helps, /^Có thể giúp hub \(khớp: mesh, openscad\)/);

  assert.deepEqual(parseOwnerTopics(' 3D Printing, 3d-models,cad,CAD ', ['3d']), { topics: ['3d-printing', '3d-models', 'cad'], invalid: [] });
  assert.deepEqual(parseOwnerTopics('c++,zebra-app,in 3d đẹp', ['zebra']), { topics: [], invalid: ['c++', 'zebra-app', 'in-3d-đẹp'] });

  // Generic terms are still better than nothing.
  fs.writeFileSync(path.join(dir, 'README.md'), '# Helper\nA Python CLI.');
  assert.deepEqual(proposeProjectRadarProfile(dir, []).topics.map((t) => t.term).sort(), ['cli', 'python']);
});

test('install-script repos are shown with a warning only when nothing else is wrong', () => {
  const profile = { topics: [{ term: 'sqlite', section: 'S' }], keywords: ['discord-bot'], avoid: [] };
  const flagged = (name: string, stars: number, safety: Partial<CoreRadarItem['safety']>) =>
    item(name, { stars, safety: { passed: false, injectionFlags: ['pipe_curl_sh'], secretFlags: [], warnings: [], installScriptOnly: true, ...safety } });
  const { picks, rejected } = selectProjectRadarPicks('p', profile, [
    flagged('a/ok', 5000, {}),
    flagged('a/new', 999, {}),
    flagged('a/oldcore', 5000, { installScriptOnly: undefined }),
    flagged('a/inject', 5000, { injectionFlags: ['pipe_curl_sh', 'ignore_instructions'] }),
    flagged('a/secret', 5000, { secretFlags: ['github_token'] }),
  ], new Set());
  assert.deepEqual(picks.map((p) => p.repoFullName), ['a/ok']);
  assert.deepEqual(rejected, ['a/new', 'a/oldcore', 'a/inject', 'a/secret']);
  const card = (lang: string) => JSON.stringify(buildHotRepoProposalCardPayload({
    ...picks[0], lang, proposalId: 'p1', safetyPassed: false, installScriptOnly: true,
  }));
  assert.match(card('vi'), /CẢNH BÁO — README có lệnh tải script/);
  assert.match(card('en'), /WARNING — The README pipes/);
});

test('radar cards show where a repo comes from, or say it is unknown', () => {
  const card = (extra: Partial<CoreRadarItem>, lang = 'vi') => JSON.stringify(buildHotRepoProposalCardPayload({
    ...item('a/b', extra), lang, proposalId: 'p1', safetyPassed: true,
  }));
  const full = card({ createdAt: '2026-12-01T00:00:00Z', ownerType: 'Organization', fastStars: true });
  assert.match(full, /Chủ repo: \*\*Tổ chức\*\*.*Tạo ngày: \*\*2026-12-01\*\*.*sao tăng rất nhanh/);
  assert.match(card({ ownerType: 'User' }, 'en'), /Owner: \*\*Individual\*\*.*Created: \*\*Unknown\*\*/);
  const bare = card({});
  assert.match(bare, /Chủ repo: \*\*Chưa rõ\*\*.*Tạo ngày: \*\*Chưa rõ\*\*/);
  assert.doesNotMatch(bare, /sao tăng/);
});

test('short private names are blocked as segments without blocking public vocabulary', () => {
  const names = ['k7q', '3d', 'myx'];
  for (const term of ['k7q', 'k7q-server', 'my_k7q.tool', 'my-x-server']) assert.equal(isPrivateTerm(term, names), true, term);
  for (const term of ['ak7qb', '3d-printing', 'sqlite']) assert.equal(isPrivateTerm(term, names), false, term);
});

test('card translation is validated, redacted and skipped when it is not needed', async () => {
  const items = [item('a/one'), item('a/unsafe', { safety: { passed: false, injectionFlags: ['x'], secretFlags: [], warnings: [] } })];
  const prompts: string[] = [];
  const answer = (rows: unknown) => async (prompt: string) => { prompts.push(prompt); return `Sure:\n${JSON.stringify({ items: rows })}`; };
  const [one, unsafe] = await localizeRadarItems(items, 'ja', answer([{ description: 'データ ghp_1234567890abcdefghij1234567890abcd', learnings: ['一'] }]));
  assert.match(one.description, /^データ/);
  assert.doesNotMatch(one.description, /ghp_1234567890/);
  assert.deepEqual([one.learnings, one.whyItMatters], [['一'], 'why']);
  assert.equal(unsafe, items[1]);
  assert.match(prompts[0], /into Japanese \(ja\)/);
  await assert.rejects(localizeRadarItems(items, 'ja', answer([])), /matching translation/);

  prompts.length = 0;
  assert.deepEqual(await localizeRadarItems(items, 'en-US', answer([])), items);
  assert.equal(prompts.length, 0);

  assert.equal(parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_LANG: 'ja' }).lang, 'ja');
  assert.throws(() => parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_LANG: 'tiếng Việt' }), /RADAR_LANG/);
});

test('scheduler project tick reports due and idle ticks and never runs the global scan', async () => {
  const seen: number[] = [];
  let due = true;
  const scheduler = new HotRepoRadarScheduler({
    store: {} as never,
    config: parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_ENABLED: 'true' }),
    onTriggerScan: async () => assert.fail('global scan must not run'),
    onProjectTick: async (nowMs) => { seen.push(nowMs); return due; },
  });
  assert.equal((await scheduler.tickOnce(1000)).triggered, true);
  due = false;
  const idle = await scheduler.tickOnce(2000);
  assert.deepEqual([idle.triggered, idle.reason], [false, 'not_due']);
  assert.deepEqual(seen, [1000, 2000]);
});

test('per-project radar: approval, opt-in, private config, own forum, dedupe, silence, read-only chat', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-proj-'));
  const ws = path.join(tmp, 'ws');
  const alphaDir = path.join(ws, 'zebrafolder');
  const betaDir = path.join(ws, 'yakfolder');
  writeProject(alphaDir, 'zebrapkg');
  writeProject(betaDir, 'yakpkg');

  const forumPosts: Array<{ forumId: string; body: string }> = [];
  const messages: Array<{ channelId: string; body: string }> = [];
  let forumsCreated = 0;
  let scanItems: CoreRadarItem[] = [item('acme/one'), item('acme/two'), item('acme/three')];
  let failScan = false;
  let failPost = false;
  const scans: Array<{ args: string[]; config: Record<string, unknown>; mode: number; file: string }> = [];
  const translations: string[] = [];
  let breakTranslation = false;
  const workerTasks: Array<{ mode: string; allowEdits: boolean }> = [];

  const reply = (value: unknown) => ({
    ok: true,
    status: 200,
    async json() { return value; },
    async text() { return JSON.stringify(value); },
  });
  const fetchImpl: FetchLike = async (rawUrl, init) => {
    const url = String(rawUrl);
    const method = init?.method ?? 'GET';
    const body = init?.body ? String(init.body) : '';
    const channelId = /\/channels\/(\d+)/.exec(url)?.[1] ?? '';
    if (method === 'GET' && url.includes('/guilds/')) return reply([]);
    if (method === 'POST' && url.includes('/guilds/')) {
      forumsCreated += 1;
      return reply({ id: '800000000000000001', name: 'radar', type: 15 });
    }
    if (method === 'GET' && channelId === UNREADABLE) return { ...reply({}), ok: false, status: 403 };
    if (method === 'GET' && channelId.startsWith('92')) return reply({ id: channelId, type: 11, parent_id: TEXT, name: 'card' });
    if (method === 'GET' && channelId) {
      if (channelId.startsWith('90')) return reply({ id: channelId, type: 11, parent_id: FORUM, name: 'card' });
      return reply({ id: channelId, type: channelId === FORUM ? 15 : 0, parent_id: null, name: 'c' });
    }
    if (method === 'POST' && url.endsWith('/threads')) {
      forumPosts.push({ forumId: channelId, body });
      const id = `90000000000000000${forumPosts.length}`;
      return reply({ id, parent_id: channelId, message: { id: `91000000000000000${forumPosts.length}` } });
    }
    if (method === 'POST' && url.includes('/messages')) {
      if (failPost) return { ...reply({}), ok: false, status: 403 };
      messages.push({ channelId, body });
      return reply({ id: `92000000000000000${messages.length}`, channel_id: channelId });
    }
    return reply({ id: 'ok' });
  };

  const runner: CommandRunner = {
    async run(_cmd, args) {
      const done = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '', timedOut: false });
      if (args.includes('radar') && args.includes('scan')) {
        const file = args[args.indexOf('--config') + 1];
        const own = args.includes('--config');
        scans.push({
          args: [...args],
          config: own ? JSON.parse(fs.readFileSync(file, 'utf8')) : {},
          mode: own ? fs.statSync(file).mode & 0o777 : 0,
          file,
        });
        if (failScan) return done({ ok: true, items: [], warnings: ['GitHub API rate limit/access denied (HTTP 403).'] });
        return done({ ok: true, items: scanItems, warnings: [], candidatesEvaluated: scanItems.length });
      }
      const decision = { effectiveTier: 'medium', groupId: 'g', modelId: '', provider: 'agy-cli' };
      if (args.includes('route')) return done({ ok: true, ...decision, driver: 'agy', decision });
      return done({ ok: false });
    },
  };
  const worker: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      const translating = task.prompt.includes('Translate every string value');
      if (translating) {
        translations.push(task.prompt);
        assert.deepEqual([task.mode, Boolean(task.allowEdits)], ['plan', false]);
      } else {
        workerTasks.push({ mode: task.mode ?? '', allowEdits: Boolean(task.allowEdits) });
      }
      const count = task.prompt.split('"whyItMatters":"why"').length - 1;
      const reply = translating && !breakTranslation
        ? JSON.stringify({ items: Array.from({ length: count }, (_, i) => ({ description: `Bản dịch ${i + 1}`, learnings: ['x'], whyItMatters: 'y' })) })
        : 'r';
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 1,
        handoff: {
          schemaVersion: 1, source: 'agy-cli', status: 'ok', summary: 's', reply,
          touchedFiles: [], commands: [], actions: [], verifyStatus: 'PASS', done: true,
        },
      };
    },
  };

  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig(ENV),
    dbPath: path.join(tmp, 'daemon.sqlite'),
    logDir: path.join(tmp, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws }),
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    coreAdapter: new CoreCliAdapter({ coreEntryPath: 'fake.ts', runner }),
    radarOptions: parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_SANDBOX_ENABLED: 'false' }),
    hermesOptions: { autoLearning: { enabled: false, skillForumName: 'skill' } },
    adapterOverrides: { agy: worker },
    webSocketFactory: () => new FakeSocket(),
    fetchImpl,
    onLogLine: () => {},
  });
  const queue = runtime.taskQueue;
  const store = runtime.store;

  try {
    const project = (name: string, workdir: string, discordChannelId: string) =>
      store.upsertProject({ name, workdir, discordChannelId, defaultMode: 'turbo', isolationMode: 'none' });
    const alpha = project('Zebra', alphaDir, FORUM);
    const beta = project('Yak', betaDir, TEXT);
    const slash = (channelId: string, sub: string, options: Record<string, string> = {}) =>
      queue.handleSlashCommand({
        commandName: 'radar', subcommand: sub, options, channelId,
        guildId: ENV.DISCORD_GUILD_ID, userId: USER, interactionId: 'i', interactionToken: 't',
      });
    const click = (channelId: string, action: string, target: string) =>
      queue.handlePanelAction({ scope: 'radar', action, target, channelId, userId: USER, interactionId: 'i', interactionToken: 't' });

    // Off by default; nothing runs without an approved profile.
    assert.equal(loadProjectRadarState(store, alpha.id).enabled, false);
    assert.match((await slash(FORUM, 'enable')).content, /Chưa có hồ sơ được duyệt/);
    assert.match((await slash(FORUM, 'scan')).content, /chưa có hồ sơ được duyệt/);
    assert.equal(await queue.runDueProjectRadarScan(), false);
    assert.equal(scans.length, 0);

    // Owner topics: checked first, then shown for approval like any other draft.
    assert.match((await slash(FORUM, 'profile', { topics: 'zebrapkg-tools' })).content, /Không dùng được: `zebrapkg-tools`/);
    assert.match((await slash(FORUM, 'profile', { topics: 'a1,b2,c3,d4' })).content, /tối đa 3/);
    assert.equal(loadProjectRadarState(store, alpha.id).draft, null);
    assert.match((await slash(FORUM, 'profile', { topics: 'mesh' })).content, /`mesh` — bạn chọn/);
    assert.equal(loadProjectRadarState(store, alpha.id).approved, null);

    // A replaced draft cannot be approved.
    await slash(FORUM, 'profile');
    const oldDraft = loadProjectRadarState(store, alpha.id).draft!.id;
    await slash(FORUM, 'profile');
    assert.equal((await click(FORUM, 'approve_enable', oldDraft)).accepted, false);
    assert.equal((await click(FORUM, 'approve_enable', loadProjectRadarState(store, alpha.id).draft!.id)).accepted, true);
    assert.equal(loadProjectRadarState(store, alpha.id).enabled, true);
    assert.equal(scans.length, 0);

    // Due scan: private throwaway config, two cards in the project's own forum.
    assert.equal(await queue.runDueProjectRadarScan(), true);
    assert.equal(forumPosts.length, 2);
    assert.ok(forumPosts.every((p) => p.forumId === FORUM));
    assert.match(forumPosts[0].body, /Giúp được gì/);
    assert.match(forumPosts[0].body, /License: \*\*MIT\*\*/);
    assert.match(forumPosts[0].body, /Cập nhật cuối: \*\*2026-12-20\*\*/);
    assert.equal(forumsCreated, 0);
    assert.equal(scans[0].mode, 0o600);
    assert.equal(fs.existsSync(scans[0].file), false);
    assert.ok((scans[0].config.profiles as unknown[]).length <= 3);
    assert.equal(scans[0].config.maxResults, 5);
    assert.doesNotMatch(JSON.stringify(scans[0].config), /languages/);
    assert.equal(scans[0].config.rankBy, 'relevance');
    assert.ok((scans[0].config.avoidTerms as string[]).includes('awesome'));
    const approvedKeywords = loadProjectRadarState(store, alpha.id).approved!.keywords;
    assert.ok(approvedKeywords.length > 0);
    for (const p of scans[0].config.profiles as Array<{ keywords: string[] }>) {
      assert.deepEqual(p.keywords, approvedKeywords);
    }
    // The summary is translated in one read-only call; the lone reply that is not JSON keeps the original.
    assert.equal(translations.length, 1);
    assert.match(translations[0], /into Vietnamese \(vi\)/);
    assert.match(forumPosts[0].body, /Bản dịch 1/);
    assert.match(forumPosts[1].body, /Bản dịch 2/);
    assert.ok(scans[0].args.includes('--no-state') && scans[0].args.includes('--include-seen'));
    assert.doesNotMatch(JSON.stringify(scans[0].config), /zebra|yak|secret|Storage/i);
    assert.equal(await queue.runDueProjectRadarScan(), false);

    // Second project, text channel: known repos (even rejected ones) are skipped, no empty messages.
    // acme/three fits, so it is not remembered as a reject.
    assert.deepEqual(loadProjectRadarState(store, alpha.id).rejected, {});
    const first = store.listProposals({ kind: 'hot_repo' })[0];
    store.resolveProposal(first.id, 'rejected', 'test');
    await slash(TEXT, 'profile');
    await click(TEXT, 'approve', loadProjectRadarState(store, beta.id).draft!.id);
    assert.equal(loadProjectRadarState(store, beta.id).enabled, false);
    scanItems = [item('acme/one'), item('ACME/Two')];
    const before = messages.length;
    assert.match((await slash(TEXT, 'scan')).content, /đăng mới \*\*0\*\*/);
    assert.deepEqual(scans.at(-1)!.config.excludeRepos, ['acme/one', 'acme/two']);
    assert.equal(messages.length, before);
    scanItems = [item('acme/beta-only')];
    await slash(TEXT, 'scan');
    assert.equal(messages.at(-1)!.channelId, TEXT);
    assert.equal(forumPosts.length, 2);
    assert.equal(forumsCreated, 0);

    const textCardThread = store.listProposals({ kind: 'hot_repo' })
      .find((p) => p.title === 'acme/beta-only')!.discordMessageId!;

    // Project scans refuse options they cannot honour; an explicit topic runs the shared scan instead.
    let scanCount = scans.length;
    assert.match((await slash(TEXT, 'scan', { limit: '3', days: '7' })).content, /không nhận `limit`, `days`/);
    assert.equal(scans.length, scanCount);

    // A dry run posts and remembers nothing.
    const junk = [1, 2, 3, 4, 5].map((n) => item(`junk/${n}`, { topics: [], description: 'unrelated' }));
    scanItems = [...junk.slice(0, 4), item('acme/dry')];
    const beforeDry = loadProjectRadarState(store, beta.id);
    const dry = await slash(TEXT, 'scan', { dry_run: 'true' });
    assert.match(dry.content, /sẽ đăng \*\*1\*\*.*\n.*acme\/dry/);
    assert.ok(scans.at(-1)!.args.includes('--dry-run'));
    assert.deepEqual(loadProjectRadarState(store, beta.id), beforeDry);
    assert.equal(store.findProposalByRepoFullName('acme/dry'), null);

    // Five unrelated repos fill one scan, then make room for others until the reject expires.
    scanItems = junk;
    await slash(TEXT, 'scan');
    scanItems = [];
    await slash(TEXT, 'scan');
    const excluded = () => (scans.at(-1)!.config.excludeRepos as string[]).filter((r) => r.startsWith('junk/'));
    assert.equal(excluded().length, 5);
    await queue.runProjectRadarScan(beta, { nowMs: Date.now() + 31 * 86_400_000 });
    assert.equal(excluded().length, 0);

    // The owner's Discord language decides the card language; a broken translation still posts the card.
    breakTranslation = true;
    scanItems = [item('acme/english', { description: '用于 Discord bot 的 sqlite' })];
    await queue.handleSlashCommand({
      commandName: 'radar', subcommand: 'scan', options: {}, channelId: TEXT, locale: 'en-US',
      guildId: ENV.DISCORD_GUILD_ID, userId: USER, interactionId: 'i', interactionToken: 't', applicationId: 'a',
    });
    assert.equal(scans.at(-1)!.config.lang, 'en');
    assert.match(translations.at(-1)!, /into American English \(en-US\)/);
    assert.match(messages.at(-1)!.body, /用于 Discord bot.*How it may help/s);
    assert.doesNotMatch(messages.at(-1)!.body, /Giúp được gì|Bỏ qua/);
    breakTranslation = false;

    // Unknown channel type: plain message, never a forum post.
    const gammaDir = path.join(ws, 'gnufolder');
    writeProject(gammaDir, 'gnupkg');
    const gamma = project('Gnu', gammaDir, UNREADABLE);
    await slash(UNREADABLE, 'profile');
    await click(UNREADABLE, 'approve', loadProjectRadarState(store, gamma.id).draft!.id);
    scanItems = [item('acme/gamma')];
    await slash(UNREADABLE, 'scan');
    assert.equal(messages.at(-1)!.channelId, UNREADABLE);
    assert.equal(forumPosts.length, 2);

    // A card that cannot be posted is forgotten and retried after 24h.
    failPost = true;
    scanItems = [item('acme/unposted')];
    const failedAt = Date.now();
    const failed = await queue.runProjectRadarScan(gamma, { nowMs: failedAt });
    assert.deepEqual([failed.repoNames, failed.cardErrors], [[], 1]);
    assert.equal(store.findProposalByRepoFullName('acme/unposted'), null);
    assert.equal(loadProjectRadarState(store, gamma.id).nextDueMs, failedAt + 86_400_000);
    failPost = false;

    // Failed scan retries after 24h.
    failScan = true;
    const now = Date.now() + 30 * 86_400_000;
    await assert.rejects(queue.runDueProjectRadarScan(now), /rate limit/);
    assert.equal(loadProjectRadarState(store, alpha.id).nextDueMs, now + 86_400_000);
    await slash(FORUM, 'disable');
    assert.equal(await queue.runDueProjectRadarScan(now + 2 * 86_400_000), false);

    // /status in a card thread (forum or text channel) shows the radar card and does not claim the thread.
    for (const [threadId, name] of [['900000000000000001', 'Zebra'], [textCardThread, 'Yak']] as const) {
      const status = await queue.handleSlashCommand({
        commandName: 'status', options: {}, channelId: threadId,
        guildId: ENV.DISCORD_GUILD_ID, userId: USER, interactionId: 'i', interactionToken: 't', applicationId: 'a',
      });
      const texts = [String(status.content)];
      for (let i = 0; i < 2; i += 1) {
        const toggled = await queue.handlePanelAction({
          scope: 'status', action: 'toggle_pause', target: '', channelId: threadId, userId: USER, interactionId: 'i', interactionToken: 't',
        });
        texts.push(String(toggled.updatedCard?.content));
      }
      for (const text of texts) {
        assert.match(text, new RegExp(`Project: \\*\\*${name}\\*\\*`));
        assert.match(text, /Radar proposal: .*\nRadar session: `new`/);
        assert.doesNotMatch(text, /Thread session/);
      }
      assert.equal(store.getThread(threadId), null);
    }
    assert.equal(store.getDaemonPaused(), false);

    // Chat inside a project card thread stays read-only although the project is turbo.
    queue.start();
    await queue.handleMessageCreate({
      messageId: 'm1', channelId: '900000000000000001', guildId: ENV.DISCORD_GUILD_ID,
      authorId: USER, content: 'repo này dùng được không?', isBot: false,
    } as never);
    await queue.waitForIdle();
    assert.deepEqual(workerTasks, [{ mode: 'plan', allowEdits: false }]);

    // Same for a thread the owner opens from a card in a text channel (thread ID = card message ID).
    await queue.handleMessageCreate({
      messageId: 'm2', channelId: textCardThread, guildId: ENV.DISCORD_GUILD_ID,
      authorId: USER, content: 'sửa code theo repo này đi', isBot: false,
    } as never);
    await queue.waitForIdle();
    assert.deepEqual(workerTasks[1], { mode: 'plan', allowEdits: false });
    assert.equal(workerTasks.length, 2);

    // An explicit topic leaves project mode even in a project channel.
    scanCount = scans.length;
    failScan = false;
    scanItems = [];
    await slash(TEXT, 'scan', { topic: 'ai-agents-mcp', dry_run: 'true' });
    assert.equal(scans.length, scanCount + 1);
    assert.ok(scans.at(-1)!.args.includes('ai-agents-mcp'));

    // Old card buttons still work.
    const open = store.listProposals({ kind: 'hot_repo', status: 'pending' })[0];
    const outcome = await queue.handleProposalDecision({
      proposalId: open.id, action: 'reject', channelId: open.discordChannelId!, userId: USER,
      interactionId: 'i', interactionToken: 't',
    });
    assert.equal(outcome.accepted, true);
  } finally {
    await queue.stop();
    store.close();
  }
});
