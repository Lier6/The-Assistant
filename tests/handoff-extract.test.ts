import assert from 'node:assert/strict';
import test from 'node:test';
import { AgyCliAdapter } from '../src/adapters/agy-cli-adapter.ts';
import { extractWorkerHandoff } from '../src/adapters/handoff-extract.ts';
import { AdapterError, type CommandRunner } from '../src/adapters/types.ts';

function fakeRunner(responseText: string): CommandRunner {
  return {
    async run() {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          event: 'result',
          result: { status: 'SUCCESS', response: responseText },
        }),
      };
    },
  };
}

test('extractWorkerHandoff repairs unescaped double quotes inside reply (and in AgyCliAdapter)', async () => {
  const malformed =
    '{"summary":"Kiểm tra README xong.","reply":"1. **Ngược thứ tự bước 2-3**: Bước 2 bảo chạy setup rồi Bước 3 mới bảo *"Tạo bot Discord, dán 5 giá trị"*.\\n2. Ví dụ escaped: \\"hello\\"\\n\\n```bash\\nsudo bash /opt/check.sh\\n```","status":"ok","verifyStatus":"SKIPPED","touchedFiles":[],"commands":["git status"],"actions":[]}';

  const handoff = extractWorkerHandoff(malformed, 'agy-cli', { allowPlainTextChatFallback: true });
  assert.equal(handoff.summary, 'Kiểm tra README xong.');
  assert.equal(handoff.status, 'ok');
  assert.equal(handoff.verifyStatus, 'SKIPPED');
  assert.deepEqual(handoff.commands, ['git status']);
  assert.match(handoff.reply ?? '', /\*"Tạo bot Discord, dán 5 giá trị"\*/);
  assert.match(handoff.reply ?? '', /"hello"/);
  assert.match(handoff.reply ?? '', /```bash\nsudo bash \/opt\/check\.sh\n```/);
  assert.doesNotMatch(handoff.reply ?? '', /"verifyStatus"/);
  assert.doesNotMatch(handoff.reply ?? '', /^\{"summary"/);

  const adapter = new AgyCliAdapter({ bin: 'agy', runner: fakeRunner(malformed), preflightUsage: false });
  const res = await adapter.execute({
    runId: 'run_unescaped_quotes',
    prompt: 'check readme',
    cwd: process.cwd(),
    allowPlainTextChatFallback: true,
  });
  assert.equal(res.handoff.summary, 'Kiểm tra README xong.');
  assert.equal(res.handoff.status, 'ok');
  assert.doesNotMatch(res.handoff.reply ?? '', /^\{"summary"/);
});

test('extractWorkerHandoff preserves blocked status, touchedFiles, and commands on malformed JSON', () => {
  const malformed =
    '{"summary":"Cần duyệt sudo","reply":"Hãy chạy "sudo bash x.sh" sau khi kiểm tra.","status":"blocked","verifyStatus":"PASS","touchedFiles":["a.ts"],"commands":["sudo bash x.sh"],"actions":[{"kind":"command","command":"sudo bash x.sh","detail":"Prepared script"}]}';

  const handoff = extractWorkerHandoff(malformed, 'agy-cli', { allowPlainTextChatFallback: true });
  assert.equal(handoff.status, 'blocked');
  assert.equal(handoff.verifyStatus, 'PASS');
  assert.deepEqual(handoff.touchedFiles, ['a.ts']);
  assert.deepEqual(handoff.commands, ['sudo bash x.sh']);
  assert.deepEqual(handoff.actions, [{ kind: 'command', command: 'sudo bash x.sh', detail: 'Prepared script' }]);
  assert.equal(handoff.reply, 'Hãy chạy "sudo bash x.sh" sau khi kiểm tra.');
});

test('extractWorkerHandoff repairs literal newlines and invalid backslash escapes inside reply', () => {
  const malformed =
    '{"summary":"Sửa Windows path","reply":"Dòng 1\nĐường dẫn C:\\etc\\assistant và mẫu \\.","status":"ok","verifyStatus":"PASS","touchedFiles":[],"commands":[],"actions":[]}';

  const handoff = extractWorkerHandoff(malformed, 'agy-cli');
  assert.equal(handoff.status, 'ok');
  assert.equal(handoff.reply, 'Dòng 1\nĐường dẫn C:\\etc\\assistant và mẫu \\.');
});

test('extractWorkerHandoff handles leading prose before malformed handoff JSON', () => {
  const malformed =
    'Mình đã kiểm tra xong:\n{"summary":"Xong","reply":"Ghi chú "quan trọng" ở đây.","status":"ok","verifyStatus":"SKIPPED","touchedFiles":[],"commands":[],"actions":[]}';

  const handoff = extractWorkerHandoff(malformed, 'agy-cli');
  assert.equal(handoff.summary, 'Xong');
  assert.equal(handoff.reply, 'Ghi chú "quan trọng" ở đây.');
});

test('extractWorkerHandoff does not truncate reply on embedded JSON snippet with summary and status', () => {
  const malformed =
    '{"summary":"Giải thích JSON","reply":"Mẫu lỗi: {"summary":"x","status":"ok"} kèm chữ "raw" chưa escape.","status":"blocked","verifyStatus":"SKIPPED","touchedFiles":[],"commands":[],"actions":[]}';

  const handoff = extractWorkerHandoff(malformed, 'agy-cli');
  assert.equal(handoff.status, 'blocked');
  assert.equal(handoff.summary, 'Giải thích JSON');
  assert.equal(handoff.reply, 'Mẫu lỗi: {"summary":"x","status":"ok"} kèm chữ "raw" chưa escape.');
});

test('extractWorkerHandoff still fails closed on plain text and missing summary', () => {
  assert.throws(
    () => extractWorkerHandoff('Just a plain text reply without JSON.', 'agy-cli'),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_JSON',
  );
  assert.throws(
    () => extractWorkerHandoff('{"status":"ok","reply":"no summary"}', 'agy-cli'),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_JSON',
  );
});
