import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry, normalizeDriverKey } from '../src/adapters/registry.ts';
import type { CoreCliAdapter } from '../src/adapters/index.ts';
import { TheAssistantOrchestrator, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { runSetup } from '../src/setup.ts';
import { AssistantStore } from '../src/store/index.ts';

type Cli = 'agy' | 'claude' | 'codex';

function withEngine<T>(enabled: Cli[], core: boolean, fn: (engine: TaskExecutionEngine, providers: unknown[]) => Promise<T>): Promise<T> {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const providers: unknown[] = [];
  const route = async (opts: { provider?: string }, effectiveTier: string) => {
    providers.push(opts.provider);
    return { ok: true, groupId: 'light-ops', provider: 'agy-cli', modelId: 'gemini-x', effectiveTier };
  };
  const engine = new TaskExecutionEngine({
    store,
    orchestrator: new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm', channelId: 'c' }; } },
    }),
    adapterRegistry: new AdapterRegistry({
      agyOptions: { enabled: enabled.includes('agy') },
      claudeOptions: { enabled: enabled.includes('claude') },
      codexOptions: { enabled: enabled.includes('codex') },
    }),
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: os.tmpdir() }),
    ...(core
      ? {
          coreAdapter: {
            route: (tier: string, opts: object) => route(opts, tier),
            routeAuto: (_prompt: string, opts: object) => route(opts, 'medium'),
          } as unknown as CoreCliAdapter,
        }
      : {}),
    skipBinaryExistsCheck: true,
  });
  return fn(engine, providers).finally(() => store.close());
}

test('auto lands on an enabled CLI, with or without the core', async () => {
  for (const [enabled, driver, provider] of [
    [['agy', 'claude', 'codex'], 'agy', undefined],
    [['claude'], 'claude-cli', 'claude-cli'],
    [['codex'], 'codex-cli', 'codex-cli'],
  ] as const) {
    await withEngine([...enabled], false, async (engine) => {
      assert.equal((await engine.resolveRoute('medium')).driver, driver);
      assert.deepEqual(engine.listEnabledHarnesses(), [...enabled]);
    });
    await withEngine([...enabled], true, async (engine, providers) => {
      const route = await engine.resolveRoute('auto', undefined, 'fix the bug');
      assert.equal(normalizeDriverKey(route.driver), driver);
      assert.equal(route.modelId === 'gemini-x', driver === 'agy');
      assert.deepEqual(providers, [provider]);
    });
  }
});

test('an explicit choice of a disabled CLI is never swapped for another one', async () => {
  await withEngine(['claude'], true, async (engine) => {
    assert.equal((await engine.resolveRoute('medium', undefined, undefined, { preferredProvider: 'agy-cli' })).driver, 'agy-cli');
    assert.equal((await engine.resolveRoute('medium', undefined, undefined, { preferredModel: 'gemini-x' })).driver, 'agy-cli');
  });
  await assert.rejects(
    new AdapterRegistry({ agyOptions: { enabled: false } }).resolve('agy').execute({ runId: 'r', prompt: 'p', cwd: os.tmpdir() }),
    /AGY_CLI_ENABLED=true/,
  );
});

test('run works without agy installed and fails clearly when no CLI is enabled', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-choice-')));
  const run = (flags: Record<string, string>) => {
    const result = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, '../bin/the-assistant.ts'), 'run', '--prompt', 'x', '--dry-run', '--json', '--db', path.join(dir, 'a.sqlite')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          THE_ASSISTANT_WORKDIR: dir,
          AGY_CORE_ENTRY: '',
          AGY_CLI_BIN: 'missing-agy',
          CLAUDE_CLI_BIN: process.execPath,
          CODEX_CLI_ENABLED: 'false',
          ...flags,
        },
      },
    );
    return { status: result.status, json: JSON.parse(result.stdout) as { workerName?: string; error?: { message: string } } };
  };
  try {
    const claude = run({ AGY_CLI_ENABLED: 'false', CLAUDE_CLI_ENABLED: 'true' });
    assert.equal(claude.status, 0);
    assert.equal(claude.json.workerName, 'claude-code-cli');
    const none = run({ AGY_CLI_ENABLED: 'false', CLAUDE_CLI_ENABLED: 'false' });
    assert.equal(none.status, 2);
    assert.match(none.json.error!.message, /No AI CLI is enabled/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setup enables the CLIs you name, or the ones it finds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-setup-'));
  const flags = async (name: string, detectedClis: Cli[], cliAnswers?: string[]) => {
    const envPath = path.join(dir, name);
    await runSetup({
      envPath,
      coreDir: path.join(dir, 'no-core'),
      workdir: dir,
      detectedClis,
      log: () => {},
      ...(cliAnswers ? { ask: async (q: string) => (q.startsWith('AI CLI') ? (cliAnswers.shift() ?? '') : '') } : {}),
    });
    return [...fs.readFileSync(envPath, 'utf8').matchAll(/^(AGY|CLAUDE|CODEX)_CLI_ENABLED=(\w+)$/gm)].map((m) => m[2]);
  };
  try {
    assert.deepEqual(await flags('a', ['claude']), ['false', 'true', 'false']);
    assert.deepEqual(await flags('b', ['agy'], ['gpt', 'Claude, codex']), ['false', 'true', 'true']);
    assert.deepEqual(await flags('c', ['agy'], ['']), ['true', 'false', 'false']);
    assert.deepEqual(await flags('d', []), ['false', 'false', 'false']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
