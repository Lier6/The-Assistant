import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { isReadOnlyCommand } from '../src/policy/readonly-command.ts';

const decide = (command: string) => new PolicyGate().evaluate({
  handoff: {
    schemaVersion: 1, source: 'claude-code', status: 'ok', summary: 'checked', verifyStatus: 'PASS',
    touchedFiles: [], actions: [], commands: [command],
  },
  consecutiveErrors: 0,
}).decision;

test('read-only status queries and searches do not raise a HITL card', () => {
  for (const command of [
    'systemctl is-active the-assistant',
    'systemctl is-enabled the-assistant 2>/dev/null',
    'systemctl show the-assistant -p ActiveState,SubState -p NRestarts --no-pager',
    'cd /w && ls src; grep -rnE "System/privileged|systemctl" src --include=*.ts | head -40; grep -rnE "WAITING_HITL|Waiting HITL" src --include=*.ts | head -15',
    'cd /w && /usr/bin/grep -rnE "System/privileged|systemctl|WAITING_HITL" src | head -40',
    'cd /w && sed -n 60,340p src/policy/policy-gate.ts; /usr/bin/grep -rn "systemctl" test tests 2>/dev/null | head',
  ]) {
    assert.equal(decide(command), 'AUTO_APPROVE', command);
  }
});

test('anything that can change state or is not fully understood still raises a card', () => {
  for (const command of [
    'systemctl restart the-assistant',
    'systemctl stop the-assistant',
    'sudo systemctl is-active the-assistant',
    'systemctl show the-assistant',
    'systemctl show the-assistant -p Environment',
    'systemctl show -p ActiveState',
    'systemctl is-active x && systemctl restart x',
    'systemctl is-active x; sudo ls',
    'systemctl -H host is-active x',
    'ls; systemctl restart x',
    'grep a f | sudo tee g',
    'grep a f & sudo ls',
    'grep a f\nsudo ls',
    'grep "$(sudo ls)" f',
    'grep "`sudo ls`" f',
    'ls $(sudo ls)',
    'grep sudo f > /etc/x',
    'grep sudo <(sudo ls)',
    'grep "a\\" ; sudo ls',
    "sed -n '1e sudo ls' f",
    'sed -i s/a/sudo/ f',
    'sed -n 1p {-i,f} sudo',
    'find . -name sudo -exec sudo ls ;',
    'bash -c "sudo ls"',
    'FOO=1 grep sudo f',
  ]) {
    assert.equal(isReadOnlyCommand(command), false, command);
    assert.equal(decide(command), 'HITL_REQUIRED', command);
  }
});

test('read-only commands that touch secret files still raise a card', () => {
  assert.equal(decide('cat .env'), 'HITL_REQUIRED');
  assert.equal(decide('grep sudo certs/server.key'), 'HITL_REQUIRED');
});

test('git merge-base and merge-tree only read; real merges into main still raise a card', () => {
  for (const command of [
    'git log --oneline -n 15 main && echo "---MERGE-BASE---" && git merge-base main HEAD',
    'git merge-base --is-ancestor HEAD main',
    'git merge-tree --write-tree main HEAD',
  ]) {
    assert.equal(decide(command), 'AUTO_APPROVE', command);
  }
  for (const command of [
    'git merge main',
    'git merge --no-ff feature && git log main',
    'git merge-base main HEAD && git merge main',
    'git merge-base main HEAD; git push origin main',
    'git merge-index git-merge-one-file -a main',
  ]) {
    assert.equal(decide(command), 'HITL_REQUIRED', command);
  }
});
