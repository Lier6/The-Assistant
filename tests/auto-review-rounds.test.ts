import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { WorkerExecutionResult, WorkerTaskInput } from '../src/adapters/types.ts';
import { normalizeHandoffObject } from '../src/adapters/types.ts';
import { splitDiffs } from '../src/review/diff-parts.ts';
import { readVerdict } from '../src/review/verdict.ts';
import { createRepoFollowup, createWorktreeFollowup } from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-review-rounds-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  git('init', '-q');
  write('a.txt', 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const project = store.upsertProject({ name: 'P', workdir: root, discordChannelId: 'c1' });
  const wt = store.createWorktree({
    projectId: project.id, threadId: null, repoWorkdir: root, worktreePath: root,
    branchName: 'cloud/rounds', baseSha: git('rev-parse', 'HEAD'),
  });
  const asked: WorkerTaskInput[] = [];
  const sent: string[] = [];
  const logs: string[] = [];
  type Reply = string | Error;
  let next: Reply | ((diff: string) => Reply) = 'VERDICT: PASS';
  const reviewer = {
    name: 'claude-code-cli',
    async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
      asked.push(task);
      const diff = task.untrustedInputs!.filter((u) => u.label === 'worktree_diff').map((u) => u.content).join('');
      const reply = typeof next === 'function' ? next(diff) : next;
      if (reply instanceof Error) throw reply;
      return {
        adapter: 'claude-code-cli', exitCode: 0, durationMs: 1,
        handoff: {
          schemaVersion: 1, source: 'claude-code-cli', status: 'ok', summary: 'ok', reply,
          touchedFiles: [], commands: [], actions: [], verifyStatus: 'SKIPPED',
        },
      };
    },
  };
  const deps = {
    store,
    adapterRegistry: new AdapterRegistry({ adapters: { 'claude-cli': reviewer } }),
    autoReview: true,
    send: async (_channel: string, content: string) => void sent.push(content),
    onLog: (level: string, event: string, message: string) => void logs.push(`${level} ${event} ${message}`),
  };
  const followup = createWorktreeFollowup(deps);
  let runs = 0;
  return {
    root, git, write, store, deps, asked, sent, logs,
    review: async (reply: Reply | ((diff: string) => Reply)) => {
      next = reply;
      await followup({ worktreeId: wt.id, channelId: 'c1', runId: `r${(runs += 1)}`, workerName: 'claude-cli' });
    },
    answer: (reply: string) => void (next = reply),
    input: (label: string) => asked.at(-1)!.untrustedInputs!.filter((u) => u.label === label).map((u) => u.content).join(''),
    cleanup() {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('the second review gets the last findings and only what changed since, committed or not', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'two\n');
    fx.write('new.txt', 'untracked\n');
    fx.write('.env', 'X=hidden-value\n');
    await fx.review('VERDICT: FAIL\n- [Chặn] a.txt sai');
    assert.match(fx.input('worktree_diff'), /\+two/);
    assert.equal(fx.input('previous_review'), '');
    assert.doesNotMatch(fx.asked[0]!.prompt, /previous_review/);
    assert.match(fx.asked[0]!.prompt, /blocking only if/);
    assert.match(fx.asked[0]!.prompt, /"\[Hiếm\]" for a real problem that only rare input/);
    assert.match(fx.asked[0]!.prompt, /Đáng sửa: có[\s\S]*Đáng sửa: không/);
    assert.match(fx.git('status', '--porcelain'), /\?\? new\.txt/, 'the real index is untouched');

    // Committing what was already reviewed is no change; b.txt is.
    fx.write('b.txt', 'fix\n');
    fx.git('add', 'a.txt', 'new.txt', 'b.txt');
    fx.git('commit', '-qm', 'fix');
    await fx.review('VERDICT: PASS\n- [Góp ý] thêm test');
    assert.match(fx.input('worktree_diff'), /\+fix/);
    assert.doesNotMatch(fx.input('worktree_diff'), /two|untracked|hidden-value/);
    assert.match(fx.input('previous_review'), /a\.txt sai/);
    assert.match(fx.asked[1]!.prompt, /only what changed since/);

    await fx.review('VERDICT: FAIL');
    assert.equal(fx.asked.length, 2, 'nothing new, nothing to review');
  } finally {
    fx.cleanup();
  }
});

test('two FAILs in a row ask the owner what to do; a PASS starts the count again', async () => {
  const fx = fixture();
  try {
    const verdicts = ['FAIL', 'FAIL', 'PASS', 'FAIL', 'FAIL', 'FAIL'];
    for (const [i, verdict] of verdicts.entries()) {
      fx.write('a.txt', `change ${i}\n`);
      await fx.review(`**VERDICT: ${verdict}**\n- x`);
    }
    assert.deepEqual(fx.sent.map((m) => /FAIL (\d) lần liên tiếp/.exec(m)?.[1] ?? null), [null, '2', null, null, '2', '3']);
  } finally {
    fx.cleanup();
  }
});

test('changes a review did not cover are sent again', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'first\n');
    await assert.rejects(fx.review(new Error('down')));
    fx.write('b.txt', 'second\n');
    await fx.review('VERDICT: PASS');
    assert.match(fx.input('worktree_diff'), /\+first[\s\S]*\+second/, 'the failed review covered nothing');
  } finally {
    fx.cleanup();
  }
});

/** A file whose diff fills most of a part. */
const long = (word: string) => `${word} line\n`.repeat(9_000);
const filesIn = (task: WorkerTaskInput) =>
  [...task.untrustedInputs!.filter((u) => u.label === 'worktree_diff').map((u) => u.content).join('').matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);

test('a long change is split so that every file is reviewed, and read only once', async () => {
  const fx = fixture();
  try {
    for (const name of ['b', 'c', 'd']) fx.write(`${name}.txt`, long(name));
    await fx.review((diff) => (diff.includes('+d line')
      ? 'VERDICT: FAIL\n- [Góp ý] tên biến\n- [Chặn] d.txt crash → Đáng sửa: có'
      : 'VERDICT: PASS\n- [Hiếm] ít gặp'));
    assert.deepEqual(fx.asked.map(filesIn), [['b.txt'], ['c.txt'], ['d.txt']]);
    assert.match(fx.asked[1]!.prompt, /part 2 of 3/);
    assert.match(fx.input('all_changed_files'), /b\.txt\n.*c\.txt\n.*d\.txt/);
    const message = fx.sent.join('\n');
    assert.match(message, /chia 3 phần và soát đủ mọi file/);
    assert.match(message, /VERDICT: FAIL\n- \[Chặn\] d\.txt crash[\s\S]*\[Hiếm\][\s\S]*\[Góp ý\] tên biến/, 'most serious first');
    assert.match(fx.logs.at(-1)!, /auto_review_done .*verdict=FAIL .*blocking=1 failures=1 .*parts=3 unread=0/);

    fx.write('d.txt', `${long('d')}fixed\n`);
    await fx.review('VERDICT: PASS');
    assert.equal(fx.asked.length, 4, 'only what changed since, in one go');
    assert.match(fx.input('worktree_diff'), /\+fixed/);
    assert.match(fx.input('previous_review'), /d\.txt crash/);
    assert.doesNotMatch(fx.asked.at(-1)!.prompt, /too long for one reviewer/);
  } finally {
    fx.cleanup();
  }
});

test('a part that failed is no PASS, and only its files come back in the next review', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'v1\n');
    await fx.review('VERDICT: FAIL\n- [Chặn] lỗi cũ');
    for (const name of ['b', 'c', 'd']) fx.write(`${name}.txt`, long(name));
    await fx.review((diff) => (diff.includes('+b line') ? new Error('timed out') : 'VERDICT: PASS'));
    assert.match(fx.sent.at(-1)!, /chưa soát\*\*: `b\.txt` \(timed out\)[\s\S]*chưa tính là PASS/);
    assert.match(fx.logs.at(-1)!, /auto_review_unclear .*verdict=none .*failures=1 .*parts=3 unread=1/);

    await fx.review('VERDICT: FAIL\n- [Chặn] lỗi mới');
    assert.deepEqual(filesIn(fx.asked.at(-1)!), ['b.txt']);
    assert.match(fx.input('previous_review'), /lỗi cũ/, 'the part that was to check the old finding failed');
    assert.match(fx.sent.at(-1)!, /FAIL 2 lần liên tiếp/);
  } finally {
    fx.cleanup();
  }
});

test('what is too long for all parts is reviewed the next time, generated files last', async () => {
  const fx = fixture();
  try {
    fx.write('a.lock', long('lock'));
    for (let i = 1; i <= 6; i += 1) fx.write(`f${i}.txt`, long(`f${i}`));
    await fx.review('VERDICT: PASS');
    assert.equal(fx.asked.length, 6);
    assert.match(fx.sent.at(-1)!, /chưa soát\*\*: `a\.lock`\. Lần review sau sẽ soát tiếp/);
    await fx.review('VERDICT: PASS');
    assert.deepEqual(fx.asked.slice(6).map(filesIn), [['a.lock']]);
    await fx.review('VERDICT: PASS');
    assert.equal(fx.asked.length, 7, 'nothing left');
  } finally {
    fx.cleanup();
  }
});

test('splitDiffs loses nothing and names the file of every piece', () => {
  const file = (name: string, body: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1,99 @@\n${body}`;
  const body = Array.from({ length: 300 }, (_, i) => `+line ${i}\n`).join('');
  const diff = file('small.ts', '+x\n') + file('big one.ts', body) + file('wide.js', `+${'w'.repeat(2_500)}\n`);
  const { parts, unread } = splitDiffs([{ source: 'r', diff }], 1_000, 99);
  const texts = parts.flatMap((p) => p.diffs.map((d) => d.diff));
  assert.ok(texts.every((t) => t.length <= 1_000 && t.startsWith('diff --git ')));
  const all = texts.join('');
  for (let i = 0; i < 300; i += 1) assert.ok(all.includes(`+line ${i}\n`));
  assert.equal(all.match(/w{20,}/g)!.join('').length, 2_500);
  assert.deepEqual([...new Set(parts.flatMap((p) => p.files.map((f) => f.file)))], ['small.ts', 'big one.ts', 'wide.js']);
  assert.deepEqual(unread, []);

  const short = [{ source: 'x', diff: 'one' }, { source: 'y', diff: 'two' }];
  assert.deepEqual(splitDiffs(short, 1_000, 99).parts.map((p) => p.diffs), [short], 'short diffs stay together');
  assert.deepEqual(splitDiffs([{ source: 'r', diff }], 1_000, 1).unread.map((f) => f.file), ['big one.ts', 'wide.js']);
});

test('repositories edited outside a worktree keep their rounds per thread', async () => {
  const fx = fixture();
  try {
    const followup = createRepoFollowup({ ...fx.deps, roots: [fx.root] });
    const turn = async (threadId: string, text: string) => {
      const task = fx.store.enqueueTask({ prompt: 'p', workdir: fx.root, source: 'test', requestedBy: 'u', threadId });
      const before = await followup.before(fx.root);
      fx.write('a.txt', `${text}\n`);
      await followup.after(before, { channelId: 'c1', runId: `run-${text}`, workerName: 'claude-cli', taskId: task.id });
    };
    fx.answer('VERDICT: FAIL\n- [Chặn] lỗi cũ');
    await turn('t1', 'v1');
    await turn('t1', 'v2');
    assert.match(fx.input('previous_review'), /lỗi cũ/);
    assert.match(fx.sent.at(-1)!, /FAIL 2 lần liên tiếp/);
    await turn('t2', 'v3');
    assert.equal(fx.input('previous_review'), '');
    assert.doesNotMatch(fx.sent.at(-1)!, /liên tiếp/);
  } finally {
    fx.cleanup();
  }
});

test('readVerdict uses the JSON field, then the text, then the blocking findings', () => {
  const read = (review: string, verdict?: 'PASS' | 'FAIL') => {
    const r = readVerdict(verdict ? { verdict } : {}, review);
    return `${r.verdict ?? 'none'}/${r.source}${r.overruled ? '/overruled' : ''}`;
  };
  assert.equal(read('- [Góp ý] x', 'PASS'), 'PASS/json');
  assert.equal(read('không ghi gì', 'FAIL'), 'FAIL/json');
  for (const line of ['VERDICT: FAIL', '**VERDICT: FAIL**', '🧐 Verdict - FAIL', 'KẾT LUẬN: **FAIL**', 'KẾT LUẬN: FAIL'.normalize('NFD')]) {
    assert.equal(read(`${line}\n- x`), 'FAIL/text', line);
  }
  assert.equal(read('- [Chặn] a.ts crash\n  → Đáng sửa: có, hay gặp'), 'FAIL/findings');
  assert.equal(read('VERDICT: PASS\n- **[Chặn]** a.ts crash'), 'FAIL/findings/overruled');
  assert.equal(read('- [Chặn] a.ts crash', 'PASS'), 'FAIL/findings/overruled');

  // Mentions of [Chặn] that do not block.
  assert.equal(read('VERDICT: PASS\n- Không còn lỗi [Chặn] nào'), 'PASS/text');
  assert.equal(read('VERDICT: PASS\n- [Chặn] Không có.\n- [Góp ý] thêm test'), 'PASS/text');
  assert.equal(read('VERDICT: PASS\n- [Chặn] Không có lỗi chặn nào.\n\nTóm lại code ổn.'), 'PASS/text');
  assert.equal(read('VERDICT: PASS\n- [Chặn] x\n  → Đáng sửa: **không**, rất hiếm'), 'PASS/text');
  assert.equal(read('VERDICT: PASS\n- [Chặn] Không có kiểm tra null nên crash'), 'FAIL/findings/overruled');

  // A verdict quoted inside a finding is not the verdict.
  assert.equal(read('- [Góp ý] test thiếu ca "VERDICT: FAIL"'), 'none/missing');
  assert.equal(read('Không đọc được diff.'), 'none/missing');
});

test('handoffs keep a valid verdict and drop anything else', () => {
  assert.equal(normalizeHandoffObject({ summary: 's', verdict: 'fail' }, 'x').verdict, 'FAIL');
  assert.ok(!('verdict' in normalizeHandoffObject({ summary: 's', verdict: 'maybe' }, 'x')));
});

test('reviews without the exact verdict line still end the rounds', async () => {
  const fx = fixture();
  try {
    for (const [i, reply] of ['- [Chặn] lỗi A', 'VERDICT: PASS\n- [Chặn] lỗi A'].entries()) {
      fx.write('a.txt', `v${i}\n`);
      await fx.review(reply);
    }
    assert.match(fx.input('previous_review'), /lỗi A/);
    assert.match(fx.sent.at(-1)!, /tính là FAIL[\s\S]*FAIL 2 lần liên tiếp/);
    assert.match(fx.logs.at(-1)!, /^warn auto_review_done run=r2 .*verdict=FAIL source=findings blocking=1 failures=2 previous=yes .*overruled=PASS/);
  } finally {
    fx.cleanup();
  }
});

test('an unclear review is reported and logged, and keeps the earlier findings and count', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'v1\n');
    await fx.review('Không đọc được diff.');
    assert.match(fx.sent.at(-1)!, /không ghi rõ PASS hay FAIL/);
    assert.match(fx.logs.at(-1)!, /^warn auto_review_unclear .*verdict=none .*reply="Không đọc được diff\."/);

    fx.write('b.txt', 'v2\n');
    await fx.review('VERDICT: FAIL\n- [Chặn] lỗi B');
    assert.match(fx.input('worktree_diff'), /\+v1[\s\S]*\+v2/, 'the unclear review covered nothing');

    fx.write('b.txt', 'v3\n');
    await fx.review('Hết giờ.');
    assert.doesNotMatch(fx.sent.at(-1)!, /liên tiếp/);
    fx.write('b.txt', 'v4\n');
    await fx.review('VERDICT: FAIL\n- [Chặn] lỗi B');
    assert.match(fx.input('previous_review'), /lỗi B/);
    assert.match(fx.sent.at(-1)!, /FAIL 2 lần liên tiếp/);
  } finally {
    fx.cleanup();
  }
});

test('every review leaves a log line: done, skipped or failed', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'v1\n');
    await fx.review('VERDICT: PASS');
    await fx.review('VERDICT: PASS');
    fx.write('a.txt', 'v2\n');
    await assert.rejects(fx.review(new Error('down')));
    assert.deepEqual(fx.logs.map((l) => l.split(' ').slice(0, 2).join(' ')), [
      'info auto_review_done', 'info auto_review_skipped', 'warn auto_review_failed',
    ]);
    assert.match(fx.logs[2]!, /run=r3 subject=worktree:\S+ .*reason=down/);
  } finally {
    fx.cleanup();
  }
});
