/**
 * Proves the commands reach the gate through the PATH shims used by agy and codex. Every program here
 * is a fake that only records that it ran: no real terraform, kubectl, npm, gh or database is called.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PreExecGate, type PreExecRequest } from '../src/policy/preexec-gate.ts';

const PROGRAMS = [
  'terraform', 'tofu', 'terragrunt', 'kubectl', 'oc', 'helm', 'docker', 'podman', 'docker-compose',
  'podman-compose', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'gh', 'psql', 'sqlite3', 'sqlite',
  'mysql', 'mariadb', 'duckdb', 'clickhouse', 'clickhouse-client', 'cockroach', 'sqlcmd', 'wrangler',
  'dropdb', 'dropuser', 'mysqladmin',
];

test('agy/codex shims hold destructive commands and pass everyday ones', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-shim-'));
  const fakeDir = path.join(root, 'fake');
  const shimDir = path.join(root, 'shims');
  const ran = path.join(root, 'ran.log');
  fs.mkdirSync(fakeDir);
  for (const name of PROGRAMS) {
    fs.writeFileSync(path.join(fakeDir, name), `#!/bin/sh\necho ${name} >> '${ran}'\n`, { mode: 0o755 });
  }
  const originalPath = process.env.PATH;
  const requests: PreExecRequest[] = [];
  let approve = false;
  const gate: PreExecGate = new PreExecGate({
    targets: ['agy', 'codex'],
    shimDir,
    agyPluginDir: '',
    timeoutMs: 5000,
    onRequest: async (request) => {
      requests.push(request);
      setImmediate(() => gate.decide(request.id, approve, 'tester'));
    },
  });
  try {
    process.env.PATH = `${fakeDir}${path.delimiter}${originalPath}`;
    await gate.start();
    const env = gate.workerEnv('run_1', process.env, 'codex');
    const run = (name: string, args: string[], where: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<number>((resolve) => {
      execFile(path.join(shimDir, name), args, { env, ...where }, (err) => resolve(err ? Number(err.code) : 0));
    });

    // Never fall through to a real program: each shim must end in the fake one.
    for (const name of PROGRAMS) {
      const shim = fs.readFileSync(path.join(shimDir, name), 'utf8');
      assert.ok(shim.includes(`exec '${path.join(fakeDir, name)}'`), name);
    }

    const held: Array<[string, string[]]> = [
      ['terraform', ['destroy']],
      ['tofu', ['apply']],
      ['kubectl', ['-n', 'prod', 'delete', 'pod', 'x']],
      ['helm', ['uninstall', 'web']],
      ['docker', ['compose', 'down', '-v']],
      ['docker', ['system', 'prune', '-f']],
      ['docker-compose', ['down', '-v']],
      ['psql', ['-c', 'DROP TABLE users']],
      ['sqlite3', ['a.db', 'DELETE FROM users']],
      ['mysql', ['-e', "TRUNCATE t; SELECT 'x'"]],
      ['npm', ['publish']],
      ['pnpm', ['publish']],
      ['yarn', ['publish']],
      ['npx', ['wrangler', 'd1', 'execute', 'db', '--command', 'DROP TABLE t']],
      ['gh', ['pr', 'merge', '1']],
      ['gh', ['repo', 'delete', 'o/r']],
      ['gh', ['release', 'delete', 'v1']],
      ['gh', ['api', '-X', 'DELETE', 'repos/o/r']],
      ['bash', ['-lc', 'cd . && terraform destroy']],
      ['env', ['psql', '-c', 'DROP TABLE users']],
    ];
    for (const [name, args] of held) {
      const before = requests.length;
      assert.equal(await run(name, args), 126, `${name} ${args.join(' ')}`);
      assert.equal(requests.length, before + 1, `${name} ${args.join(' ')}`);
    }
    assert.equal(fs.existsSync(ran), false, 'a denied command must not run');

    const passed: Array<[string, string[]]> = [
      ['npm', ['test']],
      ['docker', ['compose', 'ps']],
      ['docker', ['run', '--rm', 'alpine']],
      ['kubectl', ['get', 'pods']],
      ['terraform', ['plan']],
      ['gh', ['pr', 'view', '1']],
      ['psql', ['-c', 'SELECT * FROM users']],
      ['sqlite3', ['a.db', 'DELETE FROM users WHERE id = 1']],
    ];
    const before = requests.length;
    for (const [name, args] of passed) assert.equal(await run(name, args), 0, `${name} ${args.join(' ')}`);
    assert.equal(requests.length, before);
    assert.equal(fs.readFileSync(ran, 'utf8').trim().split('\n').length, passed.length);

    // One approval covers the program the approved shell line starts.
    approve = true;
    assert.equal(await run('bash', ['-c', 'psql -c "DROP TABLE users"']), 0);
    assert.equal(requests.length, before + 1, 'the inner psql must not ask a second time');

    // An approval covers exactly the approved argv, never a shorter or different one.
    const narrow: Array<[string, string[], string[]]> = [
      ['terraform', ['destroy', '-target=module.a'], ['destroy']],
      ['kubectl', ['delete', 'pod', 'web-10'], ['delete', 'pod', 'web-1']],
      ['gh', ['pr', 'merge', '12'], ['pr', 'merge', '1']],
      ['psql', ['-c', 'DROP TABLE a b'], ['-c', 'DROP TABLE', 'a', 'b']],
    ];
    for (const [name, approved, other] of narrow) {
      const start = requests.length;
      approve = true;
      assert.equal(await run(name, approved), 0);
      approve = false;
      assert.equal(await run(name, other), 126, `${name} ${other.join(' ')}`);
      assert.equal(requests.length, start + 2, `${name} ${other.join(' ')}`);
    }

    // The same holds when the approval was for a whole shell line, including through wrappers.
    for (const line of ['cd . && terraform destroy -auto-approve', 'env TF_LOG=1 terraform destroy -auto-approve']) {
      const start = requests.length;
      approve = true;
      assert.equal(await run('bash', ['-ce', line]), 0, line);
      assert.equal(requests.length, start + 1, line);
    }
    approve = false;
    assert.equal(await run('terraform', ['destroy']), 126);

    // Extra shell parameters, another directory or another target variable are a different command.
    const sub = path.join(root, 'other');
    fs.mkdirSync(sub);
    const variants: Array<[string, string[], { cwd?: string; env?: NodeJS.ProcessEnv }, string, string[]]> = [
      ['bash', ['-c', 'terraform destroy'], {}, 'bash', ['-c', 'terraform destroy', 'extra']],
      ['terraform', ['apply'], {}, 'terraform', ['apply', '-auto-approve']],
      ['tofu', ['destroy'], { cwd: sub }, 'tofu', ['destroy']],
      ['helm', ['uninstall', 'web'], { env: { ...env, KUBECONFIG: '/nowhere' } }, 'helm', ['uninstall', 'web']],
      ['terragrunt', ['destroy'], { env: { ...env, TF_WORKSPACE: 'prod' } }, 'terragrunt', ['destroy']],
    ];
    for (const [name, args, where, otherName, otherArgs] of variants) {
      const start = requests.length;
      approve = true;
      assert.equal(await run(name, args), 0, name);
      approve = false;
      assert.equal(await run(otherName, otherArgs, where), 126, `${otherName} ${otherArgs.join(' ')}`);
      assert.equal(requests.length, start + 2, `${otherName} ${otherArgs.join(' ')}`);
    }
  } finally {
    process.env.PATH = originalPath;
    await gate.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
