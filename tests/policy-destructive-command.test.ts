/** Strings only: nothing here runs any of the commands under test. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commandArgvs,
  createApprovalGrant,
  isDestructiveCommand,
  isTargetEnvVar,
  shellScriptIndex,
  waitsForEarlierCommand,
} from '../src/policy/destructive-command.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';

const decide = (command: string) => new PolicyGate().evaluate({
  handoff: {
    schemaVersion: 1, source: 'claude-code', status: 'ok', summary: 'checked', verifyStatus: 'PASS',
    touchedFiles: [], actions: [], commands: [command],
  },
  consecutiveErrors: 0,
}).decision;

const expectAll = (decision: string, commands: string[]) => {
  const wrong = commands.filter((command) => decide(command) !== decision);
  assert.deepEqual(wrong, [], `expected ${decision}`);
};

test('confirmed bypasses raise a HITL card', () => {
  expectAll('HITL_REQUIRED', [
    'terraform destroy',
    'kubectl delete pod web-1',
    'docker compose down -v',
    'psql -c "DROP TABLE users"',
    'sqlite3 a.db "DELETE FROM users"',
    'npm publish',
    'gh pr merge 12',
    'gh repo delete owner/repo',
  ]);
});

test('commands of the same kind raise a HITL card', () => {
  expectAll('HITL_REQUIRED', [
    'terraform apply', 'tofu apply -auto-approve', 'tofu destroy', 'helm uninstall web',
    'docker system prune -af', 'docker-compose down --volumes', 'docker volume prune',
    'psql -c "TRUNCATE users"', 'mysql -e "delete from users;"', 'psql --command="drop database app"',
    'sqlite3 a.db "DELETE FROM a WHERE id=1; DELETE FROM b"',
    'psql -c "DELETE FROM users -- WHERE id=1"',
    'echo "DROP TABLE users" | psql app',
    'psql app <<SQL\nDROP TABLE users;\nSQL',
    'sqlite3 a.db <<< "DELETE FROM users"',
    'dropdb app',
    'cat <<EOF | psql app\nDROP TABLE users;\nEOF',
    'psql -c "ALTER TABLE users DROP email"',
    'pnpm publish', 'yarn publish', 'yarn npm publish', 'bun publish', 'npm unpublish pkg@1.0.0',
    'gh release delete v1', 'gh api -X DELETE repos/o/r', 'gh api repos/o/r --method=DELETE', 'gh api -XDELETE x',
  ]);
});

test('flags, chains, wrappers and nested shells do not hide them', () => {
  expectAll('HITL_REQUIRED', [
    'terraform -chdir=infra destroy', 'kubectl -n prod --context main delete deploy web',
    'docker --context prod compose -f a.yml -p x down -t 5 -v', 'helm -n prod uninstall web',
    'npm --registry https://r.example publish', 'pnpm -r --filter web publish', 'gh -R o/r pr merge 1',
    'npm test && npm publish', 'cd infra; terraform destroy', 'git status || kubectl delete ns a', 'ls\nterraform destroy',
    'bash -c "terraform destroy"', "sh -lc 'cd a && kubectl delete pod x'", 'bash -c "psql -c \\"DROP TABLE users\\""',
    "eval 'helm uninstall web'", 'env TF_LOG=1 terraform apply', 'TF_LOG=1 terraform apply',
    'timeout 60 terraform apply', 'nohup kubectl delete pod x &', 'xargs -n1 kubectl delete pod',
    '/usr/local/bin/terraform destroy', '(cd a && terraform destroy)', 'echo $(terraform destroy)', 'echo "`npm publish`"',
    'docker compose exec db psql -U u -c "DROP TABLE users"', 'kubectl exec pod -- psql -c "TRUNCATE t"',
    'if true; then terraform destroy; fi', 'bash <<EOF\nterraform destroy\nEOF',
    'npx wrangler d1 execute db --command "DROP TABLE users"',
  ]);
});

test('everyday and read-only commands stay auto-approved', () => {
  expectAll('AUTO_APPROVE', [
    'npm test', 'git status', 'docker compose ps', 'docker compose down', 'docker compose up -d', 'docker ps',
    'kubectl get pods', 'kubectl -n prod describe pod x', 'terraform plan', 'terraform plan -destroy', 'tofu validate',
    'helm list', 'gh pr view 12', 'gh release view v1', 'gh api repos/o/r', 'npm run build', 'npm install',
    'SELECT * FROM users', 'psql -c "SELECT * FROM users"', 'sqlite3 a.db "DELETE FROM users WHERE id = 1"',
    'psql -c "SELECT \'drop table\' AS s"', 'sqlite3 a.db ".tables"', 'grep "DROP TABLE" src',
    'grep -rn "terraform destroy" docs', 'echo "npm publish"', 'git commit -m "drop table; kubectl delete"',
    'cat <<EOF > notes.md\nterraform destroy\nEOF', 'ls # terraform destroy', 'python3 cleanup.py',
    'docker run --rm alpine echo hi', 'psql -c "ALTER TABLE t ALTER COLUMN a DROP NOT NULL"',
  ]);
});

test('variables, odd shell flags and runners do not hide them', () => {
  expectAll('HITL_REQUIRED', [
    'kubectl -n ${NS} delete pod x', 'terraform -chdir=${TF_DIR} destroy', 'psql ${DB_URL} -c "DROP TABLE t"',
    'echo ${X:-$(terraform destroy)}', '{ terraform destroy; }', 'f() { npm publish; }',
    'cat <<EOF > f\n$(terraform destroy)\nEOF', 'cat <<EOF > f\n`npm publish`\nEOF',
    'pnpm -w publish', 'npm exec -- terraform destroy', 'npm x terraform destroy',
    'npm exec wrangler d1 execute db --command "DROP TABLE t"', 'bun x wrangler d1 execute db --command "DROP TABLE t"',
    'npx -c "terraform destroy"', 'npm exec --call="helm uninstall web"', 'terragrunt run --all destroy',
    "bash -ce 'terraform destroy'", "bash -o pipefail -ec 'terraform destroy'",
    'find . -name x -exec dropdb app ;', 'command dropdb app',
  ]);
});

test('lookups and dry runs stay auto-approved, anything that turns the dry run off does not', () => {
  expectAll('AUTO_APPROVE', [
    'command -v dropdb', 'find . -name dropdb', 'npm install x', 'echo ${HOME}', 'cat <<\'EOF\' > f\n$(terraform destroy)\nEOF',
    'cat <<EOF > f\n\\$(terraform destroy)\nEOF',
    'kubectl delete pod x --dry-run=client', 'kubectl delete -f a.yml --dry-run=server',
    'npm publish --dry-run', 'pnpm publish --dry-run=true', 'bun publish --dry-run',
  ]);
  expectAll('HITL_REQUIRED', [
    'kubectl delete pod x --dry-run=none', 'kubectl delete pod x --dry-run=client --dry-run=none',
    'kubectl exec p -- kubectl delete pod x', 'npm publish --dry-run=false', 'npm publish --dry-run false',
    'npm publish --dry-run --no-dry-run', 'npm publish -- --dry-run',
  ]);
});

test('workspace flags, shell -o values, arithmetic, ANSI quotes and kube flags do not hide them', () => {
  expectAll('HITL_REQUIRED', [
    'npm -w app exec -- terraform destroy', 'npm --workspace app x terraform destroy',
    "bash -c -o pipefail 'terraform destroy'", "bash -ceuo pipefail 'terraform destroy'",
    "bash -c +O extglob -- 'terraform destroy'",
    '((1<<2))\nterraform destroy', '(( x = 1 << 2 ))\nnpm publish', 'for ((i=0;i<1<<2;i++)); do ls; done\ndropdb app',
    '((cd a) ; (terraform destroy))', '((x = $(terraform destroy)))', "sh -c '((terraform destroy))'",
    "$'terraform' destroy", "terraform $'\\x64estroy'", "psql -c $'DROP\\tTABLE t'", "bash -c $'ls\\nterraform destroy'",
    '$"terraform" destroy',
    'kubectl --certificate-authority ca.crt delete pod x', 'kubectl --client-certificate c --client-key k delete pod x',
    'kubectl --tls-server-name h --cache-dir /tmp/c delete pod x', 'helm --kube-apiserver https://h uninstall web',
  ]);
  expectAll('AUTO_APPROVE', ['((1<<2))\nls', 'echo $((1<<2))', "echo $'terraform destroy'", 'npm -w app exec -- eslint .']);
});

test('podman-compose, target-named containers, shell scripts and zsh -o flags are read correctly', () => {
  expectAll('HITL_REQUIRED', [
    'podman-compose exec db psql -c "DROP TABLE t"',
    'podman-compose run db dropdb app',
    'docker compose exec mysql mysqladmin -f drop app',
    'docker compose exec psql terraform destroy',
    'docker exec sh sh -c "terraform destroy"',
    'sudo -u mysql terraform destroy',
    "bash --rcfile evil.sh -ic 'terraform destroy'",
    "bash --init-file=evil.sh -c 'terraform destroy'",
    "zsh -c -opipefail 'terraform destroy'",
    "zsh -opipefail -c 'terraform destroy'",
    "zsh -copipefail 'terraform destroy'",
    "bash -oc pipefail 'terraform destroy'",
    'docker run --rm alpine rm -rf x',
  ]);
  expectAll('AUTO_APPROVE', [
    'bash deploy.sh -c "terraform destroy"',
    'bash -- -c "terraform destroy"',
    'docker compose exec mysql psql -c "SELECT 1"',
  ]);
  assert.equal(shellScriptIndex(['deploy.sh', '-c', 'terraform destroy'], 'bash'), -1);
  assert.equal(shellScriptIndex(['-o', 'pipefail', 'deploy.sh', '-c', 'terraform destroy'], 'bash'), -1);
  assert.equal(shellScriptIndex(['--', '-c', 'terraform destroy'], 'bash'), -1);
  assert.equal(shellScriptIndex(['-c', '-opipefail', 'terraform destroy'], 'zsh'), 2);
  assert.equal(shellScriptIndex(['-opipefail', '-c', 'terraform destroy'], 'zsh'), 2);
  assert.equal(shellScriptIndex(['-oc', 'pipefail', 'terraform destroy'], 'bash'), 2);
});

test('direct package-runner calls, command strings, extra flags and SQL objects do not hide them', () => {
  expectAll('HITL_REQUIRED', [
    'pnpm terraform destroy', 'yarn wrangler d1 execute db --command "DROP TABLE t"', 'bun gh pr merge 1',
    'pnpm -c exec "terraform destroy"', 'pnpm --shell-mode exec "cd a && kubectl delete pod x"',
    "zsh --emulate sh -c 'terraform destroy'",
    'npm --scope @a publish', 'npm --auth-type legacy publish', 'npm --globalconfig /tmp/rc publish',
    'pnpm --publish-branch main publish', 'pnpm recursive publish', 'pnpm multi publish', 'pnpm m publish',
    'env -S "terraform destroy"', 'env -S"terraform destroy"', 'env --split-string="helm uninstall web"',
    'env -iS "terraform" destroy', 'flock /tmp/l -c "terraform destroy"', 'flock /tmp/l --command="npm publish"',
    'parallel "terraform destroy {}" ::: a', 'su -c"terraform destroy"', 'su root --command="dropdb app"',
    'sudo env -S "terraform destroy"', 'sudo ssh host "terraform destroy"', 'nohup su -c "npm publish"',
    'xargs flock /tmp/l -c "terraform destroy"', 'sudo npx -c "terraform destroy"',
    `echo "$(echo ')'; terraform destroy)"`, `x=$(printf "%s" ")" && npm publish)`,
    "cat <<EOF\n$(echo it's)\n$(terraform destroy)\nEOF",
    'psql -c "DROP PROCEDURE p"', 'psql -c "DROP OWNED BY bob"', 'psql -c "DROP TABLESPACE t"',
  ]);
  expectAll('AUTO_APPROVE', ['pnpm test', 'yarn add left-pad', 'bun run build', 'env -S "node app.js"', 'su -c"ls -la"',
    'env grep -rS "terraform destroy" docs', 'env LC_ALL=C grep -S "npm publish" f',
    'flock /tmp/l grep -c "npm publish" f', 'pnpm exec grep -c "npm publish" f',
  ]);
  expectAll('HITL_REQUIRED', [
    'env -u A -C /tmp -S "terraform destroy"', 'env A=1 -S "terraform destroy"', 'flock -w 5 /tmp/l -c "terraform destroy"',
    'pnpm --filter web -c exec "terraform destroy"', 'pnpm exec -c "terraform destroy"',
  ]);
});

test('a long argv is scanned once, not once per nesting level', () => {
  const started = Date.now();
  assert.equal(isDestructiveCommand('docker run '.repeat(200)), false);
  assert.equal(isDestructiveCommand(`${'sudo ssh h '.repeat(100)}"ls -la"`), false);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test('lines that change shell state or target variables grant nothing for bare inner commands', () => {
  for (const line of [
    'declare -x TF_WORKSPACE=dev; terraform destroy', 'typeset -x A=1; terraform destroy',
    'readonly A=1; terraform destroy', 'f() { local A=1; }; terraform destroy', 'builtin cd a && terraform destroy',
    'command cd a && terraform destroy', 'command -p -- cd a && terraform destroy', 'read TF_WORKSPACE; terraform destroy',
    'mapfile A; terraform destroy', 'readarray A; terraform destroy', 'printf -v TF_WORKSPACE dev; terraform destroy',
    'set -a; terraform destroy', 'set -k; terraform destroy A=1', 'set -o allexport; terraform destroy',
  ]) assert.deepEqual(commandArgvs(line), [], line);
  for (const line of ['set -euo pipefail; terraform destroy', 'set -e && terraform destroy', 'printf hi; terraform destroy']) {
    assert.ok(commandArgvs(line).some((argv) => argv[0] === 'terraform'), line);
  }
  for (const line of [
    'DATABASE_URL=x psql -c "DROP TABLE t"', 'NPM_TOKEN=x npm publish', 'NODE_AUTH_TOKEN=x npm publish',
    'PATH=/tmp/x terraform destroy',
  ]) assert.deepEqual(commandArgvs(line), [], line);
  // The `env` call itself stays covered, the bare program under another PATH does not.
  assert.deepEqual(commandArgvs('env PATH=/tmp/x terraform destroy').map((argv) => argv[0]), ['env']);
});

test('pinned runners, wrangler delete, docker TLS flags and quoted substitutions do not hide them', () => {
  expectAll('HITL_REQUIRED', [
    'npx wrangler@latest d1 delete x', 'npx npm@10 publish', 'bunx wrangler@3.1.0 delete',
    'wrangler delete', 'wrangler d1 delete db', 'wrangler r2 bucket delete b', 'wrangler kv key delete k',
    'wrangler --env prod -c w.toml r2 bucket delete b',
    'docker --tlscacert ca --tlscert c --tlskey k volume prune',
    'echo $(echo ")"); terraform destroy', 'echo "$(echo "$(echo ")")")"; terraform destroy',
    'echo $(echo ok # it\'s )\n); terraform destroy',
    "x=$(cat <<'EOF'\nit's\nEOF\n); echo 'a)'; terraform destroy",
    "echo $(echo ')'; cat <<EOF\nx\nEOF\nterraform destroy)",
  ]);
  expectAll('AUTO_APPROVE', [
    'wrangler delete --dry-run', 'wrangler deploy', 'wrangler d1 list', 'wrangler kv key get delete',
    "git commit -m \"$(cat <<'EOF'\nit's done :)\nterraform destroy\nEOF\n)\"",
  ]);
  const argvs = commandArgvs('echo $(echo ")"); terraform destroy');
  assert.equal(argvs.filter(([name]) => name === 'terraform').length, 1);
});

test('terragrunt flags, quoted SQL identifiers, extra wrappers, wrangler nested deletes, arithmetic heredocs and script shells', () => {
  expectAll('HITL_REQUIRED', [
    // Terragrunt value flags
    'terragrunt --working-dir prod destroy',
    'terragrunt --log-level debug apply',
    'terragrunt --terragrunt-working-dir prod --terragrunt-config tg.hcl destroy',
    'terragrunt --working-dir prod run --all destroy',
    'terragrunt --non-interactive destroy',
    // SQL quoted identifiers
    `psql -c 'SELECT 1 AS "it'\\''s"; DROP TABLE t; SELECT '\\''x'\\'''`,
    "mysql -e 'SELECT 1 AS `it'\\''s`; DROP TABLE t; SELECT '\\''x'\\'''",
    'psql -c \'DELETE FROM "where"\'',
    'psql -c \'TRUNCATE "users"\'',
    // Extra wrappers
    'runuser -u postgres -- dropdb app',
    'runuser -u postgres -c "terraform destroy"',
    'runuser -u postgres --command="psql -c \'DROP TABLE t\'"',
    'sudo runuser -u postgres -c "dropdb app"',
    'chroot /mnt dropdb app',
    'systemd-run --user terraform destroy',
    'unbuffer terraform destroy',
    // Wrangler nested deletes and removes
    'wrangler r2 bucket notification delete b',
    'wrangler --env prod r2 bucket notification delete b',
    'wrangler r2 bucket cors delete b',
    'wrangler r2 bucket domain remove b',
    'wrangler r2 bucket lifecycle remove b',
    'wrangler queues consumer worker remove q w',
    'wrangler secret delete MY_KEY',
    'wrangler vectorize delete-vectors idx',
    // Arithmetic `<<` and strict heredoc delimiters inside and outside substitutions
    "echo $(x=$((1<<n)); echo ')';\nterraform destroy)",
    'echo $((1<<n\n + 1)); terraform destroy',
    'echo $( ((1<<n))\nterraform destroy )',
    "echo $(cat <<'EOF'\n  EOF\n)'\nEOF\nterraform destroy)",
    "cat <<'EOF'\n  EOF\n'\nEOF\nterraform destroy",
    "echo $(cat <<-'EOF'\n\tEOF\n); terraform destroy",
  ]);
  expectAll('AUTO_APPROVE', [
    'terragrunt --working-dir prod plan',
    `psql -c 'SELECT 1 AS "it'\\''s", '\\''DROP TABLE t'\\'''`,
    'psql -c \'SELECT 1 AS "drop table"\'',
    'runuser -u postgres -- psql -c "SELECT 1"',
    'unbuffer npm test',
    'chroot /mnt ls',
    'systemd-run --user ls',
    'wrangler kv key get delete',
    'wrangler kv key put delete val',
    'wrangler kv:key get delete',
    'wrangler d1 info delete',
    'wrangler r2 object get delete',
    'wrangler r2 bucket notification get b',
    'wrangler delete --dry-run',
    "echo $(x=$((1<<n)); echo ')')",
    "cat <<'EOF'\n  EOF\nterraform destroy\nEOF",
  ]);
  const arithArgvs = commandArgvs("echo $(x=$((1<<n)); echo ')'); terraform destroy");
  assert.equal(arithArgvs.filter(([name]) => name === 'terraform').length, 1);

  const waits = (line: string) => {
    const grant = createApprovalGrant({ command: line });
    assert.ok(grant, line);
    return waitsForEarlierCommand(grant, (cmd) => decide(cmd) !== 'AUTO_APPROVE');
  };
  assert.equal(waits('bash build.sh && npm publish'), true);
  assert.equal(waits('sh -e build.sh && npm publish'), true);
  assert.equal(waits('env -i ./build.sh && npm publish'), true);
  assert.equal(waits("bash -c 'terraform destroy'"), false);
  assert.equal(waits('env terraform destroy'), false);
});

test('partly quoted and long heredoc delimiters, wrangler flag values and SQL quoting', () => {
  const long = 'A'.repeat(200);
  for (const command of [
    "echo $(cat <<E'O'F\n)'\nEOF\nterraform destroy)",
    'echo $(cat <<E\\OF\n)\'\nEOF\nterraform destroy)',
    `echo $(cat <<'${long}'\n)'\n${long}\nterraform destroy)`,
    'wrangler r2 bucket notification delete b --dry-run',
    'wrangler d1 delete db --dry-run',
    'wrangler kv key --namespace-id abc --preview false delete k',
    'wrangler kv key --binding list delete k',
    `psql -c "SELECT \\$\\$it's\\$\\$; DROP TABLE t; SELECT 'x'"`,
    `psql -c 'DO $x$ BEGIN DROP TABLE t; END $x$'`,
    `mysql -e "SELECT 'it\\'s'; DROP TABLE t; SELECT 'x'"`,
    `psql -c "SELECT 'a\\'; DROP TABLE t; SELECT 'x'"`,
  ]) assert.equal(isDestructiveCommand(command), true, command);
  for (const command of [
    'wrangler delete --dry-run',
    'wrangler kv key --binding delete get k',
    `psql -c 'SELECT $$plain text$$'`,
    `mysql -e "SELECT 'it\\'s fine'"`,
  ]) assert.equal(isDestructiveCommand(command), false, command);
});

test('escaped SQL quotes, ssh stdin, pipe relays, group redirects and flag values do not hide them', () => {
  for (const command of [
    `mysql -e 'SELECT "a\\"\'"; DROP TABLE t; SELECT "x"'`,
    'mysql -e "DROP TEMPORARY TABLE t"',
    'psql -c "DROP FOREIGN TABLE t"',
    'ssh host <<EOF\nterraform destroy\nEOF',
    'ssh -p 22 -i key user@host <<< "terraform destroy"',
    'echo "terraform destroy" | ssh -tt host',
    'echo "DROP TABLE t" | tee q.sql | psql',
    'echo "DROP TABLE t" | cat | psql',
    'cat <<EOF | tee q.sql | psql\nDROP TABLE t;\nEOF',
    '{ psql; } <<EOF\nDROP TABLE t;\nEOF',
    '( cd db && psql ) <<EOF\nDROP TABLE t;\nEOF',
    '{ { psql; }; } <<< "DROP TABLE t"',
    'wrangler --profile dev delete',
    'wrangler d1 -J delete db',
  ]) assert.equal(isDestructiveCommand(command), true, command);
  for (const command of [
    'ssh host ls <<EOF\nterraform destroy\nEOF',
    '{ psql; }; cat <<EOF\nDROP TABLE t;\nEOF',
    'wrangler --profile dev deploy',
    'wrangler d1 --remote list',
  ]) assert.equal(isDestructiveCommand(command), false, command);
});

test('a quoted command line passes its stdin on to the shell or SQL client it starts', () => {
  for (const command of [
    "ssh host 'bash -s' <<'EOF'\nterraform destroy\nEOF",
    'echo "terraform destroy" | ssh host "sudo bash"',
    'ssh -p 22 host "cd /srv && bash -s prod" <<< "terraform destroy"',
    "ssh host 'psql -d app' <<EOF\nDROP TABLE t;\nEOF",
    "su -c 'bash -s' deploy <<EOF\nterraform destroy\nEOF",
    `bash -c 'psql app' <<< "DROP TABLE t"`,
  ]) assert.equal(isDestructiveCommand(command), true, command);
  for (const command of [
    "ssh host 'bash -s' <<EOF\nuptime\nEOF",
    "ssh host 'cat > notes.txt' <<EOF\nterraform destroy\nEOF",
    `ssh host 'psql -d app' <<< "select 1"`,
  ]) assert.equal(isDestructiveCommand(command), false, command);
});

test('isTargetEnvVar picks the variables that change what a command acts on', () => {
  for (const name of ['KUBECONFIG', 'TF_VAR_region', 'AWS_PROFILE', 'PGHOST', 'DATABASE_URL', 'npm_config_registry', 'NPM_CONFIG_USERCONFIG', 'BASH_ENV']) {
    assert.equal(isTargetEnvVar(name), true, name);
  }
  for (const name of ['PATH', 'PWD', 'LANG', 'TERM', 'MY_AWS_PROFILE', 'SHLVL']) {
    assert.equal(isTargetEnvVar(name), false, name);
  }
});
