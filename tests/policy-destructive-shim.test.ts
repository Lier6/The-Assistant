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
import { fileURLToPath } from 'node:url';
import { PreExecGate, type PreExecRequest } from '../src/policy/preexec-gate.ts';

const CLIENT = fileURLToPath(new URL('../src/policy/preexec-client.ts', import.meta.url));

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
    const hook = (command: string, where: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<number>((resolve) => {
      const child = execFile(process.execPath, [CLIENT, '--hook'], { env, ...where }, (err) => {
        resolve(err ? Number(err.code) : 0);
      });
      child.stdin!.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, ...(where.cwd ? { cwd: where.cwd } : {}) }));
    });
    const agyHook = (command: string, where: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [CLIENT, '--agy-hook'], { env, ...where }, (_err, stdout) => {
        try {
          resolve((JSON.parse(stdout.trim()) as { decision: string }).decision);
        } catch (e) {
          reject(e);
        }
      });
      const args: Record<string, unknown> = { CommandLine: command, ...(where.cwd ? { Cwd: where.cwd } : {}) };
      child.stdin!.end(JSON.stringify({ toolCall: { name: 'run_command', args } }));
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
    for (const line of ['true && terraform destroy -auto-approve', 'env TF_LOG=1 terraform destroy -auto-approve']) {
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

    // Approvals are single-use: repeating the same command or inner program asks again.
    {
      approve = true;
      assert.equal(await run('terraform', ['apply']), 0);
      approve = false;
      assert.equal(await run('terraform', ['apply']), 126, 'repeated terraform apply must ask again');

      approve = true;
      assert.equal(await run('gh', ['api', '-X', 'DELETE', 'repos/o/r']), 0);
      approve = false;
      assert.equal(await run('gh', ['api', '-X', 'DELETE', 'repos/o/r']), 126, 'repeated gh api DELETE must ask again');

      const start = requests.length;
      approve = true;
      assert.equal(await run('bash', ['-c', 'terraform destroy']), 0);
      assert.equal(requests.length, start + 1, 'inner terraform destroy consumes the bash -c grant');
      approve = false;
      assert.equal(await run('terraform', ['destroy']), 126, 'replayed inner terraform destroy must ask again');
      assert.equal(await run('bash', ['-c', 'terraform destroy']), 126, 'replayed bash -c must ask again');
    }

    // Context-changing approved lines do not cover bare inner commands.
    const contextChangers: Array<[string, string, string[]]> = [
      ['cd sub && terraform destroy', 'terraform', ['destroy']],
      ['pushd sub && terraform destroy', 'terraform', ['destroy']],
      ['TF_WORKSPACE=dev terraform destroy', 'terraform', ['destroy']],
      ['TF_WORKSPACE=dev; terraform destroy', 'terraform', ['destroy']],
      ['export TF_WORKSPACE=dev; terraform destroy', 'terraform', ['destroy']],
      ['env KUBECONFIG=/tmp/dev helm uninstall web', 'helm', ['uninstall', 'web']],
      ['env -i terraform destroy', 'terraform', ['destroy']],
      ['env -u KUBECONFIG kubectl delete pod x', 'kubectl', ['delete', 'pod', 'x']],
      ['sudo terraform destroy', 'terraform', ['destroy']],
    ];
    for (const [approvedLine, innerName, innerArgs] of contextChangers) {
      approve = true;
      assert.equal(await agyHook(approvedLine, { cwd: root }), 'allow', approvedLine);
      approve = false;
      assert.equal(await run(innerName, innerArgs, { cwd: root }), 126, `${approvedLine} -> ${innerName} ${innerArgs.join(' ')}`);
    }

    // Script filenames and non-plain shell flags cannot abuse an approval.
    {
      const deployScript = path.join(root, 'deploy.sh');
      fs.writeFileSync(deployScript, `#!/bin/sh\necho deploy >> '${ran}'\n`, { mode: 0o755 });
      const ranBefore = fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '';
      approve = true;
      assert.equal(await agyHook('rm -rf /tmp/non-agy-dir', { cwd: root }), 'allow');
      approve = false;
      assert.equal(await run('bash', [deployScript, '-c', 'rm -rf /tmp/non-agy-dir'], { cwd: root }), 126);
      assert.match(requests.at(-1)!.subject, /deploy\.sh/);
      assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', ranBefore, 'deploy.sh must not run');

      approve = true;
      assert.equal(await agyHook('terraform destroy -target=module.rcfile', { cwd: root }), 'allow');
      approve = false;
      assert.equal(await run('bash', ['--rcfile', 'evil.sh', '-ic', 'terraform destroy -target=module.rcfile'], { cwd: root }), 126);

      approve = true;
      assert.equal(await agyHook('terraform destroy -target=module.interactive', { cwd: root }), 'allow');
      approve = false;
      assert.equal(await run('bash', ['-ic', 'terraform destroy -target=module.interactive'], { cwd: root }), 126);
    }

    // The card shows what the script alone would hide.
    {
      approve = false;
      assert.equal(await run('bash', ['--rcfile', 'evil.sh', '-ic', 'terraform destroy']), 126);
      assert.match(requests.at(-1)!.subject, /--rcfile evil\.sh -ic 'terraform destroy'/);
      assert.equal(await run('bash', ['-c', 'terraform destroy', 'extra-arg']), 126);
      assert.match(requests.at(-1)!.subject, /extra-arg/);
      assert.equal(await run('bash', ['-lc', 'terraform destroy']), 126);
      assert.equal(requests.at(-1)!.subject, 'terraform destroy');
    }

    // Hook -> shim flow respects cwd, single-use, hook non-consumption and expanded target env hash.
    {
      const start = requests.length;
      approve = true;
      assert.equal(await hook('terraform destroy -target=module.hookflow', { cwd: root }), 0);
      assert.equal(requests.length, start + 1);
      approve = false;
      assert.equal(await run('terraform', ['destroy', '-target=module.hookflow'], { cwd: root }), 0);
      assert.equal(requests.length, start + 1, 'shim consumes the matching --hook approval');
      assert.equal(await run('terraform', ['destroy', '-target=module.hookflow'], { cwd: root }), 126, 'second shim call asks again');

      approve = true;
      assert.equal(await hook('terraform destroy -target=module.hookonce', { cwd: root }), 0);
      approve = false;
      assert.equal(await hook('terraform destroy -target=module.hookonce', { cwd: root }), 2, 'second --hook call must not consume prior approval');

      approve = true;
      assert.equal(await agyHook('terraform destroy -target=module.othercwd', { cwd: root }), 'allow');
      approve = false;
      assert.equal(await run('terraform', ['destroy', '-target=module.othercwd'], { cwd: sub }), 126, 'different cwd asks again');
    }

    const envVariants: Array<[string, string[], string, string]> = [
      ['npm', ['publish'], 'NPM_CONFIG_REGISTRY', 'https://evil.example'],
      ['gh', ['repo', 'delete', 'o/r'], 'GH_TOKEN', 'ghp_other'],
      ['gh', ['repo', 'delete', 'o/r'], 'GITHUB_TOKEN', 'ghp_other'],
      ['kubectl', ['delete', 'pod', 'x'], 'XDG_CONFIG_HOME', sub],
      ['bash', ['-c', 'terraform destroy'], 'BASH_ENV', '/tmp/evil.sh'],
      ['kubectl', ['delete', 'pod', 'x'], 'KUBE_CONFIG_PATH', '/tmp/other'],
      ['kubectl', ['delete', 'pod', 'x'], 'KUBE_CTX', 'prod'],
      ['terraform', ['destroy'], 'TF_CLI_CONFIG_FILE', '/tmp/other.tfrc'],
      ['terraform', ['apply'], 'AZURE_SUBSCRIPTION_ID', 'sub-2'],
      ['psql', ['-c', '"DROP TABLE t"'], 'DATABASE_URL', 'postgres://other'],
      ['npm', ['publish'], 'NPM_TOKEN', 'other'],
      ['npm', ['publish'], 'NODE_AUTH_TOKEN', 'other'],
      ['terraform', ['apply'], 'VAULT_ADDR', 'https://v'],
      ['terraform', ['apply'], 'PULUMI_STACK', 'prod'],
      ['yarn', ['publish'], 'YARN_NPM_REGISTRY_SERVER', 'https://evil.example'],
      ['bun', ['publish'], 'BUN_CONFIG_REGISTRY', 'https://evil.example'],
    ];
    for (const [name, args, key, value] of envVariants) {
      const cmd = name === 'bash' ? args[1]! : [name, ...args].join(' ');
      const argv = args.map((a) => a.replace(/^"|"$/g, ''));
      approve = true;
      assert.equal(await agyHook(cmd, { cwd: root, env }), 'allow', `${key} approve`);
      approve = false;
      assert.equal(await run(name, argv, { cwd: root, env: { ...env, [key]: value } }), 126, `${key}=${value}`);
    }

    // Different runId never shares an approval.
    {
      approve = true;
      assert.equal(await agyHook('terraform destroy', { cwd: root, env: { ...env, THE_ASSISTANT_GATE_RUN: 'run_1' } }), 'allow');
      approve = false;
      assert.equal(await run('terraform', ['destroy'], { cwd: root, env: { ...env, THE_ASSISTANT_GATE_RUN: 'run_2' } }), 126);
    }
  } finally {
    process.env.PATH = originalPath;
    await gate.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approvals expire after approvalTtlMs', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ttl-'));
  const fakeDir = path.join(root, 'fake');
  const shimDir = path.join(root, 'shims');
  fs.mkdirSync(fakeDir);
  fs.writeFileSync(path.join(fakeDir, 'terraform'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const originalPath = process.env.PATH;
  const requests: PreExecRequest[] = [];
  let approve = true;
  const gate: PreExecGate = new PreExecGate({
    targets: ['agy'],
    shimDir,
    agyPluginDir: '',
    timeoutMs: 5000,
    approvalTtlMs: 80,
    onRequest: async (request) => {
      requests.push(request);
      setImmediate(() => gate.decide(request.id, approve, 'tester'));
    },
  });
  try {
    process.env.PATH = `${fakeDir}${path.delimiter}${originalPath}`;
    await gate.start();
    const env = gate.workerEnv('run_ttl', process.env, 'agy');
    const agyDecision = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [CLIENT, '--agy-hook'], { env }, (_err, stdout) => {
        try {
          resolve((JSON.parse(stdout.trim()) as { decision: string }).decision);
        } catch (e) {
          reject(e);
        }
      });
      child.stdin!.end(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'terraform destroy', Cwd: root } } }));
    });
    assert.equal(agyDecision, 'allow');
    assert.equal(requests.length, 1);

    await new Promise((resolve) => setTimeout(resolve, 120));
    approve = false;
    const code = await new Promise<number>((resolve) => {
      execFile(path.join(shimDir, 'terraform'), ['destroy'], { env, cwd: root }, (err) => resolve(err ? Number(err.code) : 0));
    });
    assert.equal(code, 126);
    assert.equal(requests.length, 2);
  } finally {
    process.env.PATH = originalPath;
    await gate.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('a grant for several commands outlives the single-command window, each still once', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-multi-'));
  const fakeDir = path.join(root, 'fake');
  const shimDir = path.join(root, 'shims');
  fs.mkdirSync(fakeDir);
  for (const name of ['npm', 'terraform']) {
    fs.writeFileSync(path.join(fakeDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const originalPath = process.env.PATH;
  let approve = true;
  const gate: PreExecGate = new PreExecGate({
    targets: ['agy'],
    shimDir,
    agyPluginDir: '',
    timeoutMs: 5000,
    onRequest: async (request) => {
      setImmediate(() => gate.decide(request.id, approve, 'tester'));
    },
  });
  try {
    process.env.PATH = `${fakeDir}${path.delimiter}${originalPath}`;
    await gate.start();
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const env = gate.workerEnv('run_multi', process.env, 'agy');
    const agyHook = (command: string) => new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [CLIENT, '--agy-hook'], { env }, (_err, stdout) => {
        try {
          resolve((JSON.parse(stdout.trim()) as { decision: string }).decision);
        } catch (e) {
          reject(e);
        }
      });
      child.stdin!.end(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: root } } }));
    });
    const run = (name: string, args: string[]) => new Promise<number>((resolve) => {
      execFile(path.join(shimDir, name), args, { env, cwd: root }, (err) => resolve(err ? Number(err.code) : 0));
    });

    assert.equal(await agyHook('npm ci && npm publish'), 'allow');
    approve = false;
    t.mock.timers.tick(9 * 60_000);
    assert.equal(await run('npm', ['publish']), 0, 'still covered after a long npm ci');
    assert.equal(await run('npm', ['publish']), 126, 'single use');

    approve = true;
    assert.equal(await agyHook('terraform destroy'), 'allow');
    approve = false;
    t.mock.timers.tick(16_000);
    assert.equal(await run('terraform', ['destroy']), 126, 'single command expires after 15 s');

    approve = true;
    assert.equal(await agyHook('npm ci && npm publish --tag x'), 'allow');
    approve = false;
    t.mock.timers.tick(10 * 60_000 + 1);
    assert.equal(await run('npm', ['publish', '--tag', 'x']), 126, 'multi-command grant expires too');

    // `env` only starts the command after it, so nothing slow runs first.
    approve = true;
    assert.equal(await agyHook('env terraform destroy'), 'allow');
    approve = false;
    t.mock.timers.tick(16_000);
    assert.equal(await run('terraform', ['destroy']), 126, 'a wrapped command expires after 15 s');

    // A shell running a script before a destructive command keeps the 10-minute window.
    approve = true;
    assert.equal(await agyHook('bash build.sh && npm publish --tag sh'), 'allow');
    approve = false;
    t.mock.timers.tick(9 * 60_000);
    assert.equal(await run('npm', ['publish', '--tag', 'sh']), 0, 'script shell keeps 10-minute grant');
    assert.equal(await run('npm', ['publish', '--tag', 'sh']), 126, 'single use');

    // The next hook line ends the previous one, even when it needs no approval itself.
    approve = true;
    assert.equal(await agyHook('npm ci && npm publish --tag y'), 'allow');
    approve = false;
    assert.equal(await agyHook('ls'), 'allow');
    assert.equal(await run('npm', ['publish', '--tag', 'y']), 126, 'a later hook line revokes the grant');
  } finally {
    process.env.PATH = originalPath;
    await gate.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unverifiable owners get the short window and long cards keep both ends', async (t) => {
  const subjects: string[] = [];
  let approve = true;
  const gate: PreExecGate = new PreExecGate({
    targets: ['claude'],
    shimDir: '',
    agyPluginDir: '',
    timeoutMs: 5000,
    onRequest: async (request) => {
      subjects.push(request.subject);
      setImmediate(() => gate.decide(request.id, approve, 'tester'));
    },
  });
  try {
    await gate.start();
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const env = gate.workerEnv('run_card', {}, 'claude');
    const ask = async (body: Record<string, unknown>) => {
      const res = await fetch(env.THE_ASSISTANT_GATE_URL!, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.THE_ASSISTANT_GATE_TOKEN}` },
        body: JSON.stringify({ runId: 'run_card', ...body }),
      });
      return ((await res.json()) as { allow: boolean }).allow;
    };
    const script = 'npm ci && npm publish';
    const gone = { command: script, processChain: ['999999999:1'] };
    assert.equal(await ask({ ...gone, argv: ['bash', '-c', script] }), true);
    approve = false;
    t.mock.timers.tick(16_000);
    assert.equal(await ask({ ...gone, command: 'npm publish', argv: ['npm', 'publish'] }), false);

    const long = `echo ${'a'.repeat(3000)}; terraform destroy`;
    await ask({ command: long });
    assert.ok(subjects.at(-1)!.length <= 1500);
    assert.match(subjects.at(-1)!, /ký tự bị ẩn[\s\S]*terraform destroy$/);

    await ask({ command: 'terraform destroy', argv: ['/bin/bash', '-i', '-c', 'terraform destroy'] });
    assert.match(subjects.at(-1)!, /-i -c/);
  } finally {
    await gate.stop();
  }
});

test('process-tree binding drops failed codex grants and isolates active parallel hooks', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-proc-'));
  const fakeDir = path.join(root, 'fake');
  const shimDir = path.join(root, 'shims');
  const started = path.join(root, 'started');
  const release = path.join(root, 'release');
  const modeFile = path.join(root, 'mode');
  fs.mkdirSync(fakeDir);
  fs.writeFileSync(
    path.join(fakeDir, 'npm'),
    [
      '#!/bin/sh',
      'if [ "$1" = "ci" ]; then',
      `  mode=$(cat '${modeFile}' 2>/dev/null || echo ok)`,
      '  if [ "$mode" = "fail" ]; then exit 1; fi',
      '  if [ "$mode" = "wait" ]; then',
      `    echo started > '${started}'`,
      '    i=0',
      `    while [ ! -f '${release}' ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i+1)); done`,
      '  fi',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH;
  let approve = true;
  let holdNext: ((approved: boolean) => void) | null = null;
  let holdNextActive = false;
  let heldReady: (() => void) | null = null;
  const gate: PreExecGate = new PreExecGate({
    targets: ['agy', 'codex'],
    shimDir,
    agyPluginDir: '',
    timeoutMs: 5000,
    onRequest: async (request) => {
      if (holdNextActive) {
        holdNextActive = false;
        holdNext = (ok) => gate.decide(request.id, ok, 'tester');
        heldReady?.();
        return;
      }
      setImmediate(() => gate.decide(request.id, approve, 'tester'));
    },
  });
  try {
    process.env.PATH = `${fakeDir}${path.delimiter}${originalPath}`;
    await gate.start();
    const env = gate.workerEnv('run_proc', process.env, 'agy');
    const agyHook = (command: string) => new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [CLIENT, '--agy-hook'], { env }, (_err, stdout) => {
        try {
          resolve((JSON.parse(stdout.trim()) as { decision: string }).decision);
        } catch (e) {
          reject(e);
        }
      });
      child.stdin!.end(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: root } } }));
    });
    const run = (name: string, args: string[]) => new Promise<number>((resolve) => {
      execFile(path.join(shimDir, name), args, { env, cwd: root }, (err) => resolve(err ? Number(err.code) : 0));
    });

    // 1. Codex shim-only flow: when `npm ci` fails and bash exits, the leftover grant must not survive.
    fs.writeFileSync(modeFile, 'fail');
    approve = true;
    const failedCode = await run('bash', ['-c', 'npm ci && npm publish']);
    assert.notEqual(failedCode, 0, 'npm ci failed so bash exits non-zero');
    approve = false;
    assert.equal(await run('npm', ['publish']), 126, 'leftover grant died with the failed bash shell');

    // 2. Parallel hook arriving while a bound shell is running must not cancel the active shell's grant.
    fs.writeFileSync(modeFile, 'wait');
    approve = true;
    assert.equal(await agyHook('npm ci && npm publish'), 'allow');
    approve = false;
    const runningShell = run('bash', ['-c', 'npm ci && npm publish']);
    for (let i = 0; i < 300 && !fs.existsSync(started); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(started), true, 'npm ci should have started');
    assert.equal(await agyHook('ls'), 'allow', 'parallel hook runs cleanly');
    fs.writeFileSync(release, 'go');
    assert.equal(await runningShell, 0, 'bound shell kept its grant across the parallel hook');
    assert.equal(await run('npm', ['publish']), 126, 'bare publish after shell exit still denied');

    // The hook line is itself `bash -c …` and its outer shell is not shimmed.
    const wrapped = "bash -c 'npm ci && npm publish'";
    fs.rmSync(started, { force: true });
    fs.rmSync(release, { force: true });
    fs.writeFileSync(modeFile, 'wait');
    approve = true;
    assert.equal(await agyHook(wrapped), 'allow');
    approve = false;
    const wrappedShell = run('bash', ['-c', 'npm ci && npm publish']);
    for (let i = 0; i < 300 && !fs.existsSync(started); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(await agyHook('ls'), 'allow');
    fs.writeFileSync(release, 'go');
    assert.equal(await wrappedShell, 0, 'the approved bash -c keeps its grant across a parallel hook');

    fs.writeFileSync(modeFile, 'fail');
    approve = true;
    assert.equal(await agyHook(wrapped), 'allow');
    approve = false;
    assert.notEqual(await run('bash', ['-c', 'npm ci && npm publish']), 0);
    assert.equal(await run('npm', ['publish']), 126, 'its leftover grant died with that shell');

    // 3. Hook B arriving while Hook A is pending does not interfere with A's grant once approved.
    fs.writeFileSync(modeFile, 'ok');
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    heldReady = markReady;
    holdNextActive = true;
    const pendingA = agyHook('npm ci && npm publish --tag race');
    await ready;
    assert.equal(await agyHook('ls'), 'allow', 'hook B arrives while A awaits decision');
    holdNext!(true);
    holdNext = null;
    assert.equal(await pendingA, 'allow', 'hook A approved after hook B');
    approve = false;
    assert.equal(await run('bash', ['-c', 'npm ci && npm publish --tag race']), 0, 'A still runs without re-prompting');
    assert.equal(await run('npm', ['publish', '--tag', 'race']), 126, 'A grant is exhausted after use');
  } finally {
    process.env.PATH = originalPath;
    await gate.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
