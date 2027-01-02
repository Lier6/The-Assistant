#!/usr/bin/env node
// Runs the real bot against a fake Discord (REST + Gateway) and a fake `claude`, and drives it with
// one command per line on stdin. See SKILL.md. Everything lives in a temp folder; nothing leaves 127.0.0.1.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN = path.join(REPO, 'bin', 'the-assistant.ts');
const TOKEN = 'fake-driver-token-0123456789-0123456789-0123456789';
const APP = '100000000000000001';
const GUILD = '100000000000000002';
const MAIN = '100000000000000003';
const USER = '100000000000000004';
const BOT_USER = '100000000000000005';

const SMOKE = `
slash help
expect /run
slash project bind name:demo workdir:demo
expect Bound channel
slash project config mode:turbo
expect turbo
settle
fake {"reply":"Wrote it","summary":"Added hello.txt","files":{"hello.txt":"hi\\n"}}
say create hello.txt
expect TASK COMPLETED[^]*Added hello.txt
settle
sh test ! -e hello.txt && test -e ../.worktrees/demo/*/hello.txt
fake {"reply":"I need to delete build","actions":[{"kind":"shell","command":"rm -rf build"}]}
reply clean up
expect HITL HIGH[^]*rm -rf build
settle
click ^approve$
expect HITL APPROVED
settle
fake {"exit":1,"stderr":"boom"}
say this one fails
expect TASK FAILED[^]*boom
settle
fake {"reply":"too late","sleepMs":60000}
say a long job
expect-button stop
click stop
expect TASK CANCELLED
settle
restart
slash status
expect Daemon state: .*RUNNING[^]*demo
`;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}… (+${text.length - max} chars)` : text);
const indent = (text) => text.split('\n').map((line) => `    ${line}`).join('\n');

// --- sandbox ---------------------------------------------------------------

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-bot-')));
const HOME = path.join(ROOT, 'home');
const WORK = path.join(ROOT, 'workspaces');
const PROJECT = path.join(WORK, 'demo');
const DB = path.join(ROOT, 'bot.sqlite');
const AGENT = path.join(ROOT, 'agent');
const LOG = path.join(ROOT, 'bot.log');

function prepareSandbox() {
  for (const dir of [HOME, PROJECT, AGENT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(HOME, '.gitconfig'), '[user]\n\tname = Driver\n\temail = driver@example.com\n[init]\n\tdefaultBranch = main\n');
  fs.writeFileSync(path.join(PROJECT, 'README.md'), '# demo\n');
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'init']]) {
    const res = spawnSync('git', args, { cwd: PROJECT, env: { PATH: process.env.PATH, HOME }, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr || res.error}`);
  }
  fs.writeFileSync(path.join(AGENT, 'next.json'), '{}');
  // The bot strips unknown env from its children, so the paths are baked into the script.
  fs.writeFileSync(path.join(AGENT, 'claude'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const dir = ${JSON.stringify(AGENT)}, args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (args.includes('/usage')) {
  out({ type: 'result', result: 'Current session: 10% used\\nCurrent week (all models): 20% used' });
} else if (!args.includes('-p')) {
  console.log('2.0.0 (Claude Code)');
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  const next = JSON.parse(fs.readFileSync(path.join(dir, 'next.json'), 'utf8'));
  const n = fs.readdirSync(dir).filter((f) => f.startsWith('call-')).length + 1;
  fs.writeFileSync(path.join(dir, 'call-' + n + '.json'), JSON.stringify({ args, cwd: process.cwd(), prompt }, null, 2));
  const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'fake-session-' + n;
  out({ type: 'system', subtype: 'init', session_id });
  out({ type: 'assistant', session_id, message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });
  setTimeout(() => {
    const files = args.includes('plan') ? {} : next.files || {};
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.resolve(name)), { recursive: true });
      fs.writeFileSync(path.resolve(name), text);
    }
    if (next.stderr) process.stderr.write(next.stderr);
    const handoff = { schemaVersion: 1, source: 'claude-code-cli', status: 'ok', summary: next.reply || 'Fake agent done (call ' + n + ')',
      touchedFiles: Object.keys(files), commands: [], actions: [], verifyStatus: 'PASS', ...next };
    for (const k of ['files', 'sleepMs', 'stderr', 'exit', 'raw']) delete handoff[k];
    const result = next.raw ?? '\`\`\`json\\n' + JSON.stringify(handoff) + '\\n\`\`\`';
    out({ type: 'result', session_id, is_error: Boolean(next.exit), result, usage: { input_tokens: 10, output_tokens: 5 } });
    process.exitCode = next.exit || 0;
  }, next.sleepMs || 0);
}
`, { mode: 0o755 });
}

// --- fake Discord ----------------------------------------------------------

const channels = new Map([[MAIN, { id: MAIN, type: 0, name: 'main', parent_id: null, guild_id: GUILD }]]);
const messages = []; // { id, alias, channel_id, author, content, embeds, components, flags, rev }
const interactions = new Map(); // token -> { name, sentAt, acked, source, original }
const requests = [];
let registered = [];
let socket = null;
let seq = 0;
let rev = 0;
let mark = 0; // `expect` only looks at messages that changed after the last action
let problems = 0;
let nextId = 200000000000000000n;
const THINKING = '(thinking…)';
const newId = () => String((nextId += 1n));
const problem = (text) => {
  problems += 1;
  console.log(`!! ${text}`);
};

const buttonsOf = (m) => (m.components ?? []).flatMap((row) => row.components ?? []);
const describeButton = (b) => (b.type === 3
  ? `<select ${b.custom_id}: ${b.options.map((o) => o.value).join(' | ')}>`
  : `[${b.emoji?.name ? `${b.emoji.name} ` : ''}${b.label ?? ''}${b.disabled ? ' (disabled)' : ''}${b.url ? ` -> ${b.url}` : ''}]`);

function textOf(m) {
  const embeds = (m.embeds ?? []).map((e) => [
    e.title && `# ${e.title}`, e.description, ...(e.fields ?? []).map((f) => `${f.name}: ${f.value}`), e.footer?.text && `-- ${e.footer.text}`,
  ].filter(Boolean).join('\n'));
  return [m.content, ...embeds, ...(m.files ?? []).map((f) => `(file ${f})`), buttonsOf(m).map(describeButton).join(' ')].filter(Boolean).join('\n');
}

const channelAlias = (id) => channels.get(id)?.alias ?? (id === MAIN ? 'main' : id);
const header = (m) => `${m.alias} in ${channelAlias(m.channel_id)}${m.flags & 64 ? ' (only you)' : ''}`;

/** The limits that make the real Discord answer 400; a fake that accepts everything would hide them. */
function invalidPayload(p) {
  const errors = [];
  const max = (what, value, limit) => {
    if (typeof value === 'string' && value.length > limit) errors.push(`${what} is ${value.length} chars (max ${limit})`);
  };
  max('content', p.content, 2000);
  let total = 0;
  for (const e of p.embeds ?? []) {
    max('embed title', e.title, 256);
    max('embed description', e.description, 4096);
    max('embed footer', e.footer?.text, 2048);
    if ((e.fields ?? []).length > 25) errors.push(`${e.fields.length} embed fields (max 25)`);
    for (const f of e.fields ?? []) {
      if (!f.name || !f.value) errors.push('embed field without name or value');
      max('embed field name', f.name, 256);
      max('embed field value', f.value, 1024);
      total += (f.name?.length ?? 0) + (f.value?.length ?? 0);
    }
    total += (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text?.length ?? 0);
  }
  if (total > 6000) errors.push(`embeds total ${total} chars (max 6000)`);
  if ((p.embeds ?? []).length > 10) errors.push('more than 10 embeds');
  if ((p.components ?? []).length > 5) errors.push('more than 5 component rows');
  const ids = new Set();
  for (const row of p.components ?? []) {
    if (!row.components?.length || row.components.length > 5) errors.push(`row with ${row.components?.length ?? 0} components (1-5)`);
    for (const c of row.components ?? []) {
      max('custom_id', c.custom_id, 100);
      max('button label', c.label, 80);
      if (c.options && (c.options.length < 1 || c.options.length > 25)) errors.push(`select with ${c.options.length} options (1-25)`);
      if (c.custom_id && ids.has(c.custom_id)) errors.push(`duplicate custom_id ${c.custom_id}`);
      ids.add(c.custom_id);
    }
  }
  return errors;
}

function post(channelId, payload, extra = {}) {
  const m = { id: newId(), alias: `m${messages.length + 1}`, channel_id: channelId, author: { id: BOT_USER, bot: true }, content: '', ...payload, ...extra, rev: ++rev };
  messages.push(m);
  console.log(`<< ${header(m)}\n${indent(clip(textOf(m), 900))}`);
  return m;
}

function edit(m, payload) {
  const before = textOf(m);
  Object.assign(m, payload, { rev: ++rev });
  if (textOf(m) !== before) console.log(`<~ ${header(m)} edited\n${indent(clip(textOf(m), before === THINKING ? 900 : 300))}`);
  return m;
}

function addChannel(channel, prefix) {
  const n = [...channels.values()].filter((c) => c.alias?.startsWith(prefix)).length + 1;
  const full = { guild_id: GUILD, alias: `${prefix}${n}`, ...channel };
  channels.set(full.id, full);
  console.log(`<< new ${prefix === 't' ? 'thread' : 'channel'} ${full.alias} "${full.name}"`);
  return full;
}

function parseBody(req, raw) {
  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('multipart/form-data')) return raw.length ? JSON.parse(raw.toString('utf8')) : {};
  const text = raw.toString('utf8');
  const payload = /name="payload_json"(?:\r\n[^\r\n]+)*\r\n\r\n([\s\S]*?)\r\n--/.exec(text);
  const files = [...text.matchAll(/filename="([^"]+)"/g)].map((m) => m[1]);
  return { ...(payload ? JSON.parse(payload[1]) : {}), files };
}

function route(method, url, body, auth) {
  const p = url.split('?')[0].replace(/^\/api/, '');
  const seg = p.split('/').filter(Boolean);
  const fail = (status, code, message) => ({ status, json: { code, message } });
  const is = (m, shape) => m === method && shape.length === seg.length && shape.every((s, i) => s === '*' || s === seg[i]);
  const byToken = seg[0] === 'interactions' || seg[0] === 'webhooks';
  if (!byToken && auth !== `Bot ${TOKEN}`) return fail(401, 0, '401: Unauthorized');
  if (!is('PUT', ['applications', APP, 'guilds', GUILD, 'commands'])) {
    const errors = invalidPayload(seg[0] === 'interactions' ? body.data ?? {} : body.message ?? body);
    if (errors.length) {
      problem(`Discord would reject ${method} ${p}: ${errors.join('; ')}`);
      return fail(400, 50035, `Invalid Form Body: ${errors.join('; ')}`);
    }
  }

  if (is('PUT', ['applications', APP, 'guilds', GUILD, 'commands'])) {
    registered = body.map((c) => ({ ...c, id: newId() }));
    return { json: registered };
  }
  if (is('GET', ['guilds', GUILD, 'channels'])) return { json: [...channels.values()].filter((c) => c.type !== 11) };
  if (is('POST', ['guilds', GUILD, 'channels'])) return { status: 201, json: addChannel({ id: newId(), type: 0, parent_id: null, ...body }, 'c') };

  if (seg[0] === 'channels') {
    const channel = channels.get(seg[1]);
    if (!channel) return fail(404, 10003, 'Unknown Channel');
    if (is('GET', ['channels', '*'])) return { json: channel };
    if (is('POST', ['channels', '*', 'messages'])) return { json: post(channel.id, body) };
    if (is('POST', ['channels', '*', 'threads'])) {
      const thread = addChannel({ id: newId(), type: 11, name: body.name, parent_id: channel.id }, 't');
      return { status: 201, json: { ...thread, ...(body.message ? { message: post(thread.id, body.message) } : {}) } };
    }
    const m = messages.find((x) => x.id === seg[3] && x.channel_id === channel.id);
    if (seg[2] === 'messages' && seg[3] && !m) return fail(404, 10008, 'Unknown Message');
    if (is('PATCH', ['channels', '*', 'messages', '*'])) return { json: edit(m, body) };
    if (is('GET', ['channels', '*', 'messages', '*'])) return { json: m };
    if (is('POST', ['channels', '*', 'messages', '*', 'threads'])) {
      // Like Discord: the thread takes the id of the message it hangs from, so a second one fails.
      if (channels.has(m.id)) return fail(400, 160004, 'A thread has already been created for this message');
      return { status: 201, json: addChannel({ id: m.id, type: 11, name: body.name, parent_id: channel.id }, 't') };
    }
  }

  if (is('POST', ['interactions', '*', '*', 'callback'])) {
    const i = interactions.get(seg[2]);
    if (!i) return fail(404, 10062, 'Unknown interaction');
    if (i.acked) {
      problem(`interaction "${i.name}" answered twice`);
      return fail(400, 40060, 'Interaction has already been acknowledged.');
    }
    i.acked = true;
    const tookMs = Date.now() - i.sentAt;
    if (tookMs > 3000) problem(`interaction "${i.name}" answered after ${tookMs} ms (Discord gives up at 3000)`);
    if (body.type === 7) i.original = edit(i.source, body.data);
    else if (body.type === 6) i.original = i.source;
    else i.original = post(i.channelId, body.type === 5 ? { content: THINKING, flags: body.data?.flags } : body.data ?? { content: `(callback type ${body.type})` });
    return { status: 204 };
  }
  if (seg[0] === 'webhooks' && seg[1] === APP) {
    const i = interactions.get(seg[2]);
    if (!i?.acked) return fail(404, 10015, 'Unknown Webhook');
    if (is('PATCH', ['webhooks', '*', '*', 'messages', '@original'])) return { json: edit(i.original, body) };
    if (is('POST', ['webhooks', '*', '*'])) {
      // Like Discord: the first follow-up takes the place of "thinking…".
      const thinking = i.original.content === THINKING;
      return { json: thinking ? edit(i.original, body) : post(i.channelId, body) };
    }
  }
  problem(`fake Discord has no route for ${method} ${p}; add it to driver.mjs`);
  return fail(404, 0, '404: Not Found');
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let out;
  try {
    const body = parseBody(req, Buffer.concat(chunks));
    out = route(req.method, req.url, body, req.headers.authorization);
    requests.push({ method: req.method, url: req.url, status: out.status ?? 200, body });
  } catch (err) {
    problem(`fake Discord crashed on ${req.method} ${req.url}: ${err.stack}`);
    out = { status: 500, json: { message: String(err) } };
  }
  res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
  res.end(out.json === undefined ? undefined : JSON.stringify(out.json));
});

server.on('upgrade', (req, sock) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const frame = (opcode, data) => {
    const head = data.length < 126 ? Buffer.from([0x80 | opcode, data.length])
      : data.length < 65536 ? Buffer.from([0x80 | opcode, 126, data.length >> 8, data.length & 255])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(data.length)); return b; })()]);
    if (!sock.destroyed) sock.write(Buffer.concat([head, data]));
  };
  const send = (obj) => frame(1, Buffer.from(JSON.stringify(obj)));
  let buf = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 127;
      let at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i & 3]);
      const opcode = buf[0] & 15;
      buf = buf.subarray(at + 4 + len);
      if (opcode === 8) { frame(8, data); sock.end(); return; }
      if (opcode === 9) frame(10, data);
      if (opcode !== 1) continue;
      const msg = JSON.parse(data.toString('utf8'));
      if (msg.op === 1) send({ op: 11 });
      if (msg.op === 2) {
        if (msg.d.token !== TOKEN) { frame(8, Buffer.from([4004 >> 8, 4004 & 255])); continue; }
        send({ op: 0, t: 'READY', s: ++seq, d: { session_id: 'fake', resume_gateway_url: gatewayUrl(), user: { id: BOT_USER }, application: { id: APP }, guilds: [{ id: GUILD }] } });
      }
      if (msg.op === 6) send({ op: 0, t: 'RESUMED', s: ++seq, d: {} });
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => { if (socket?.sock === sock) socket = null; });
  socket = { sock, send };
  send({ op: 10, d: { heartbeat_interval: 41250 } });
});

const gatewayUrl = () => `ws://127.0.0.1:${server.address().port}/gateway`;

function dispatch(type, data) {
  if (!socket) throw new Error('the bot is not connected to the Gateway');
  mark = rev;
  socket.send({ op: 0, t: type, s: ++seq, d: data });
}

const author = { id: USER, username: 'driver', bot: false };

function interact(type, name, channelId, data, source) {
  const token = `tok-${randomUUID()}`;
  interactions.set(token, { name, channelId, source, sentAt: Date.now(), acked: false });
  dispatch('INTERACTION_CREATE', {
    id: newId(), token, type, application_id: APP, guild_id: GUILD, channel_id: channelId, member: { user: author }, data,
    ...(source ? { message: source } : {}),
  });
}

// --- bot process -----------------------------------------------------------

let bot = null;
const logText = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '');

async function startBot() {
  const api = `http://127.0.0.1:${server.address().port}/api`;
  // Built from nothing, never from process.env: a real token or DB path in the shell must not reach the bot.
  const env = {
    PATH: process.env.PATH,
    HOME,
    LANG: process.env.LANG ?? 'C.UTF-8',
    TMPDIR: ROOT,
    DISCORD_BOT_TOKEN: TOKEN,
    DISCORD_APPLICATION_ID: APP,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_CHANNEL_ID: MAIN,
    DISCORD_ALLOWED_USER_IDS: USER,
    DISCORD_SLASH_COMMANDS_ENABLED: 'true',
    DISCORD_API_BASE_URL: api,
    DISCORD_GATEWAY_URL: gatewayUrl(),
    // The PATH may hold a real, signed-in agy or codex: those must stay out of reach.
    AGY_CLI_ENABLED: 'false',
    AGY_CLI_BIN: path.join(AGENT, 'agy-is-not-faked'),
    CODEX_CLI_ENABLED: 'false',
    CODEX_CLI_BIN: path.join(AGENT, 'codex-is-not-faked'),
    CLAUDE_CLI_ENABLED: 'true',
    CLAUDE_CLI_BIN: path.join(AGENT, 'claude'),
    THE_ASSISTANT_DB_PATH: DB,
    THE_ASSISTANT_LOG_DIR: path.join(ROOT, 'logs'),
    THE_ASSISTANT_WORKDIR: WORK,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--env') continue;
    const [, key, value] = /^([A-Z0-9_]+)=(.*)$/s.exec(argv[i + 1] ?? '') ?? [];
    if (!key) throw new Error('--env needs NAME=value');
    env[key] = value;
  }
  const core = option('--core');
  if (core) {
    // A copy, because core writes its lessons and skills next to its own code.
    const copy = path.join(ROOT, 'core');
    const from = path.resolve(core);
    const skip = new Set([path.join(from, '.git'), path.join(from, 'data')]);
    if (!fs.existsSync(copy)) fs.cpSync(from, copy, { recursive: true, filter: (f) => !skip.has(f) });
    Object.assign(env, { THE_CORE_BIN: process.execPath, THE_CORE_ENTRY: path.join(copy, 'bin', 'the-core.ts'), THE_CORE_ROOT: copy });
  }
  const from = logText().length;
  const fd = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, [BIN, 'start'], { cwd: ROOT, env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  bot = child;
  child.once('exit', (code, signal) => {
    if (bot === child) bot = null;
    if (!child.stopping) problem(`the bot exited by itself (code=${code}, signal=${signal}); see \`log\``);
  });
  const ready = () => ['"discord_ready"', '"discord_commands_auto_registered"'].every((s) => logText().slice(from).includes(s));
  for (const end = Date.now() + 20_000; !ready();) {
    if (!bot || Date.now() > end) throw new Error(`the bot did not get ready:\n${logText().slice(from).slice(-3000)}`);
    await sleep(50);
  }
  console.log(`-- bot ready (pid ${child.pid}, ${registered.length} slash commands)`);
}

async function stopBot() {
  const child = bot;
  if (!child) return;
  child.stopping = true;
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    problem('the bot did not stop within 15 s of SIGTERM');
    child.kill('SIGKILL');
  }, 15_000);
  const code = await exited;
  clearTimeout(timer);
  if (code === null) problem('the bot was killed');
  else if (code !== 0) problem(`the bot stopped with code ${code}`);
}

// --- commands --------------------------------------------------------------

const HELP = `say <text>              send a message in the current channel
reply <text>            same, in the newest thread
use main|t1|c1          change the current channel (starts at main)
slash <cmd> [sub] [option:value | option:"two words"]
click <regex> [m12]     press the newest button whose label or custom_id matches
pick <value> [m12]      choose a value in the newest select menu that has it
expect <regex>          wait (12 s) until something the bot posted or edited since your last action matches
expect-button <regex>   same, for an enabled button
settle                  wait until the bot has been quiet for a second
wait <seconds>
show [m12]              print messages in full
fake <json>             what the agent does from now on: reply, summary, status, files, sleepMs, exit, stderr, raw, or any handoff field
calls [n]               arguments and folder of each agent call; with n, the whole prompt
log [n]                 last n bot log lines (default 20)
sql <query>             read the bot's database
sh <command>            shell in the demo project ($DEMO, $ROOT)
restart                 stop and start the bot with the same database
quit`;

let current = MAIN;
const findChannel = (alias) => (alias === 'main' ? MAIN : [...channels.values()].find((c) => c.alias === alias)?.id);
const changed = () => messages.filter((m) => m.author.bot && m.rev > mark);

async function until(what, check, seconds = 12) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const hit = check();
    if (hit) return hit;
    if (!bot) throw new Error(`the bot is not running; ${what} never came`);
    if (Date.now() > end) throw new Error(`no ${what} after ${seconds} s. Changed since your last action:\n${changed().map((m) => `${header(m)}\n${indent(textOf(m))}`).join('\n') || '(nothing)'}`);
    await sleep(50);
  }
}

function findComponent(match, alias) {
  for (const m of messages.filter((x) => !alias || x.alias === alias).reverse()) {
    const c = buttonsOf(m).find((b) => b.custom_id && !b.disabled && match(b));
    if (c) return { m, c };
  }
  throw new Error(`no enabled button or menu matches. Try \`show\`.`);
}

function parseSlash(rest) {
  const words = [...rest.matchAll(/([a-z_]+):"((?:[^"\\]|\\.)*)"|([a-z_]+):(\S+)|(\S+)/g)];
  const bare = words.filter((w) => w[5]).map((w) => w[5].replace(/^\//, ''));
  const given = words.filter((w) => !w[5]).map((w) => ({ name: w[1] ?? w[3], value: w[2]?.replace(/\\(.)/g, '$1') ?? w[4] }));
  const command = registered.find((c) => c.name === bare[0]);
  if (!command) throw new Error(`unknown command "${bare[0]}". Registered: ${registered.map((c) => c.name).join(', ')}`);
  const subs = (command.options ?? []).filter((o) => o.type === 1);
  const sub = subs.find((o) => o.name === bare[1]);
  if (subs.length && !sub) throw new Error(`/${command.name} needs one of: ${subs.map((o) => o.name).join(', ')}`);
  if (bare.length > (sub ? 2 : 1)) throw new Error(`"${bare.at(-1)}" is not option:value`);
  // Discord checks these itself and never sends the bot a command that breaks them.
  const defs = (sub ?? command).options ?? [];
  for (const d of defs) if (d.required && !given.some((g) => g.name === d.name)) throw new Error(`option "${d.name}" is required`);
  const options = given.map((g) => {
    const d = defs.find((x) => x.name === g.name);
    if (!d) throw new Error(`no option "${g.name}". Options: ${defs.map((x) => x.name).join(', ') || 'none'}`);
    if (d.choices && !d.choices.some((c) => c.value === g.value)) throw new Error(`"${g.name}" must be one of: ${d.choices.map((c) => c.value).join(', ')}`);
    return { type: d.type, name: g.name, value: g.value };
  });
  return { name: command.name, options: sub ? [{ type: 1, name: sub.name, options }] : options };
}

const agentCalls = () => fs.readdirSync(AGENT).filter((f) => f.startsWith('call-')).map((f) => Number(f.slice(5, -5))).sort((a, b) => a - b)
  .map((n) => ({ n, ...JSON.parse(fs.readFileSync(path.join(AGENT, `call-${n}.json`), 'utf8')) }));

function say(channelId, content) {
  // Kept in the list too: the bot opens its thread on the user's message.
  const m = { id: newId(), alias: `m${messages.length + 1}`, channel_id: channelId, author, content, rev: ++rev };
  messages.push(m);
  dispatch('MESSAGE_CREATE', { ...m, guild_id: GUILD });
}

async function run(line) {
  const [, cmd, rest] = /^(\S+)\s*([\s\S]*)$/.exec(line);
  const regex = () => new RegExp(rest, 'iu');
  switch (cmd) {
    case 'say': return say(current, rest);
    case 'reply': {
      const thread = [...channels.values()].filter((c) => c.type === 11).at(-1);
      if (!thread) throw new Error('no thread yet');
      return say(thread.id, rest);
    }
    case 'use': {
      const id = findChannel(rest);
      if (!id) throw new Error(`no channel "${rest}"`);
      current = id;
      return;
    }
    case 'slash': return interact(2, line, current, parseSlash(rest));
    case 'click': {
      const [, pattern, alias] = /^(.*?)(?:\s+(m\d+))?$/.exec(rest);
      const re = new RegExp(pattern, 'iu');
      const { m, c } = findComponent((b) => b.type === 2 && (re.test(b.label ?? '') || re.test(b.custom_id)), alias);
      console.log(`-- click ${describeButton(c)} on ${m.alias}`);
      return interact(3, line, m.channel_id, { component_type: 2, custom_id: c.custom_id }, m);
    }
    case 'pick': {
      const [value, alias] = rest.split(/\s+/);
      const { m, c } = findComponent((b) => b.type === 3 && b.options.some((o) => o.value === value), alias);
      return interact(3, line, m.channel_id, { component_type: 3, custom_id: c.custom_id, values: [value] }, m);
    }
    case 'expect': {
      const re = regex();
      const m = await until(`message matching /${rest}/`, () => changed().find((x) => re.test(textOf(x))));
      return console.log(`ok expect /${rest}/ -> ${header(m)}`);
    }
    case 'expect-button': {
      const re = regex();
      const m = await until(`button matching /${rest}/`, () => changed().find((x) => buttonsOf(x).some((b) => !b.disabled && re.test(b.label ?? ''))));
      return console.log(`ok button /${rest}/ -> ${header(m)}`);
    }
    case 'settle': {
      for (const end = Date.now() + 12_000; Date.now() < end;) {
        const before = requests.length;
        await sleep(1000);
        if (requests.length === before) return;
      }
      throw new Error('the bot was still busy after 12 s');
    }
    case 'wait': return sleep(Number(rest) * 1000);
    case 'show': {
      const found = messages.filter((x) => !rest || x.alias === rest);
      if (!found.length) throw new Error(`no message ${rest}`);
      for (const m of found) {
        console.log(`${header(m)}${m.author.bot ? '' : ' (you)'}\n${indent(textOf(m))}`);
      }
      return;
    }
    case 'fake':
      JSON.parse(rest);
      return fs.writeFileSync(path.join(AGENT, 'next.json'), rest);
    case 'calls':
      for (const c of agentCalls().filter((x) => !rest || x.n === Number(rest))) {
        console.log(`call ${c.n} in ${c.cwd}\n    ${c.args.join(' ')}${rest ? `\n${c.prompt}` : ''}`);
      }
      return;
    case 'log': return console.log(logText().trimEnd().split('\n').slice(-(Number(rest) || 20)).map((l) => clip(l, 600)).join('\n'));
    case 'sql': {
      const db = new DatabaseSync(DB, { readOnly: true });
      try {
        for (const row of db.prepare(rest).all()) console.log(JSON.stringify(row));
      } finally {
        db.close();
      }
      return;
    }
    case 'sh': {
      const res = spawnSync('bash', ['-c', rest], { cwd: PROJECT, env: { PATH: process.env.PATH, HOME, ROOT, DEMO: PROJECT }, encoding: 'utf8' });
      process.stdout.write(res.stdout + res.stderr);
      if (res.status !== 0) throw new Error(`exit code ${res.status}`);
      return;
    }
    case 'restart':
      await stopBot();
      return startBot();
    case 'help': return console.log(HELP);
    default: throw new Error(`unknown command "${cmd}" (try \`help\`)`);
  }
}

async function main() {
  if (flag('--help')) return console.log(`driver.mjs [--smoke] [--keep] [--core <core repo>] [--env NAME=value]...\n\n${HELP}`);
  prepareSandbox();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  console.log(`-- sandbox ${ROOT}`);
  try {
    await startBot();
    const interactive = process.stdin.isTTY && !flag('--smoke');
    const lines = flag('--smoke') ? SMOKE.split('\n') : readline.createInterface({ input: process.stdin, ...(interactive ? { output: process.stdout, prompt: '> ' } : {}) });
    for await (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line === 'quit') break;
      console.log(`>> ${line}`);
      try {
        await run(line);
      } catch (err) {
        problem(err.message);
        // A script stops at the first failure; a person or a tmux session can go on.
        if (!interactive) break;
      }
    }
  } catch (err) {
    problem(err.message);
  } finally {
    await stopBot();
    server.close();
    server.closeAllConnections();
    socket?.sock.destroy();
    if (flag('--keep')) console.log(`-- kept ${ROOT}`);
    else fs.rmSync(ROOT, { recursive: true, force: true });
  }
  console.log(problems ? `FAILED: ${problems} problem(s)` : 'PASSED');
  // A terminal on stdin would keep the process alive.
  process.exit(problems ? 1 : 0);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await stopBot();
    if (!flag('--keep')) fs.rmSync(ROOT, { recursive: true, force: true });
    process.exit(130);
  });
}

await main();
