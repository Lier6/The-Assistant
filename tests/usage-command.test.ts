import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyCliAdapter } from '../src/adapters/agy-cli-adapter.ts';
import { SLASH_COMMAND_DEFINITIONS, SLASH_COMMAND_NAMES } from '../src/discord/commands.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('/usage command is registered with limit and project scope choices', () => {
  assert.ok(SLASH_COMMAND_NAMES.includes('usage'));
  const def = SLASH_COMMAND_DEFINITIONS.find((c) => c.name === 'usage');
  assert.ok(def);
  const scopeOpt = def.options?.find((o) => o.name === 'scope');
  assert.ok(scopeOpt);
  assert.deepEqual(
    scopeOpt.choices?.map((c) => c.value),
    ['limit', 'project'],
  );
});

test('/usage limit formats quota buckets and /usage project reports SQLite usage', async () => {
  const tmpDir = createTempDir('the-assistant-usage-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });
  const policy = { defaultRoot: tmpDir, allowedRoots: [tmpDir] };

  const proj = store.upsertProject({
    name: 'the-assistant',
    workdir: tmpDir,
    discordChannelId: '100000000000000001',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });
  store.recordProjectUsageDelta(proj.id, 'Gemini Models', 4.25);
  store.recordProjectUsageDelta(proj.id, 'Gemini Models', 1.75);

  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy: policy,
    engine: {
      async executeTask() {
        throw new Error('not used');
      },
    },
    checkUsage: async () => ({
      ok: true,
      checkedBuckets: ['Gemini Models', 'Claude and GPT models'],
      buckets: [
        {
          bucket: 'Gemini Models',
          remainingPercent: 82.5,
          usedPercent: 17.5,
          resetHint: 'in 2h',
          resetAtMs: null,
        },
        {
          bucket: 'Claude and GPT models',
          remainingPercent: 100,
          usedPercent: 0,
          resetHint: null,
          resetAtMs: null,
        },
      ],
    }),
  });

  const limitRes = await queue.handleSlashCommand({
    interactionId: '1',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'limit' },
  });
  assert.equal(limitRes.ephemeral, true);
  assert.match(limitRes.content, /Gemini Models.*82\.5%.*remaining.*17\.5% used.*in 2h/);
  assert.match(limitRes.content, /Claude and GPT models.*100\.0%.*remaining/);

  const projectRes = await queue.handleSlashCommand({
    interactionId: '2',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'project' },
  });
  assert.equal(projectRes.ephemeral, true);
  assert.match(projectRes.content, /the-assistant.*Gemini Models.*6\.00%.*2 run\(s\)/);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AgyCliAdapter.inspectUsage returns low/exhausted buckets without throwing or setting cooldown', async () => {
  const tmpDir = createTempDir('the-assistant-usage-inspect-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });

  const adapter = new AgyCliAdapter({
    bin: 'agy',
    cooldownStore: store,
    minRemainingPercent: 10,
    runner: {
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    id: 'gemini',
                    buckets: [
                      {
                        id: 'gemini-5h',
                        remaining_fraction: 0.02,
                        reset_time: Math.floor(Date.now() / 1000) + 3600,
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      },
    },
  });

  const evaluation = await adapter.inspectUsage({ groupId: 'heavy-gemini' });
  assert.equal(evaluation.ok, false);
  assert.equal(evaluation.buckets.length, 1);
  assert.equal(evaluation.buckets[0]?.bucket, 'gemini-5h');
  assert.equal(Math.round(evaluation.buckets[0]?.remainingPercent ?? -1), 2);
  assert.equal(store.getActiveCooldownGroups().length, 0);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
