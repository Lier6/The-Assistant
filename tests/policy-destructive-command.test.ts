/** Strings only: nothing here runs any of the commands under test. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
