import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SLASH_COMMAND_DEFINITIONS } from '../src/discord/commands.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const DOCS = ['README.md', 'README.vi.md', ...fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

test('every slash command is listed in the README and the reference, in both languages', () => {
  for (const file of ['README.md', 'README.vi.md', 'docs/REFERENCE.md', 'docs/REFERENCE.vi.md']) {
    const listed = [...read(file).matchAll(/^\| `\/([a-z]+)/gm)].map((m) => m[1]).sort();
    assert.deepEqual(listed, SLASH_COMMAND_DEFINITIONS.map((c) => c.name).sort(), file);
  }
});

test('links between the docs point at files and headings that exist', () => {
  const slug = (heading: string) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
  for (const file of DOCS) {
    for (const [, link] of read(file).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      const [target, anchor] = link!.split('#') as [string, string?];
      const dest = target ? path.join(path.dirname(file), target) : file;
      assert.ok(fs.existsSync(path.join(ROOT, dest)), `${file}: ${link}`);
      if (!anchor) continue;
      const headings = [...read(dest).matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]!));
      assert.ok(headings.includes(decodeURIComponent(anchor)), `${file}: ${link}`);
    }
  }
});

test('install scripts parse, refuse root, and stop before touching anything when a tool is missing', { skip: process.platform === 'win32' }, () => {
  for (const file of ['install.sh', 'deploy/install-user-service.sh', 'deploy/start.sh']) {
    execFileSync('bash', ['-n', path.join(ROOT, file)], { stdio: 'pipe' });
  }
  for (const file of ['install.sh', 'deploy/install-user-service.sh']) assert.match(read(file), /"\$EUID" -ne 0/, file);
  assert.doesNotMatch(read('install.sh'), /^\s*sudo /m);

  if (process.getuid?.() === 0) return;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'install-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const bash = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
  const run = () => spawnSync(bash, [path.join(ROOT, 'install.sh')], { env: { HOME: home, PATH: bin }, encoding: 'utf8' });
  const tool = (name: string, body = 'exit 0') => fs.writeFileSync(path.join(bin, name), `#!${bash}\n${body}\n`, { mode: 0o755 });

  tool('uname', 'echo Linux');
  const noTools = run();
  assert.equal(noTools.status, 1);
  assert.match(noTools.stderr, /Thiếu: git curl tar/);
  for (const name of ['git', 'curl', 'tar']) tool(name);
  const noCli = run();
  assert.equal(noCli.status, 1);
  assert.match(noCli.stderr, /Chưa có AI CLI nào/);
  assert.deepEqual(fs.readdirSync(home), ['bin']);
  fs.rmSync(home, { recursive: true, force: true });
});
