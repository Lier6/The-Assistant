/** One-command onboarding: env file with absolute paths, routing preset, memory index. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DiscordTokenError, discoverDiscordValues } from './discord/auto-setup.ts';
import { validateAgyCliBin, validateClaudeCliBin, validateCodexCliBin } from './policy/workdir.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The token comes first: with it, the IDs are looked up instead of asked. */
const PROMPTS = [
  ['DISCORD_BOT_TOKEN', ''],
  ['DISCORD_APPLICATION_ID', 'Application ID'],
  ['DISCORD_GUILD_ID', 'Server (guild) ID'],
  ['DISCORD_CHANNEL_ID', 'Channel ID'],
  ['DISCORD_ALLOWED_USER_IDS', 'Discord User ID của bạn'],
] as const;

const CLIS = {
  agy: { envKey: 'AGY_CLI_ENABLED', validate: validateAgyCliBin },
  claude: { envKey: 'CLAUDE_CLI_ENABLED', validate: validateClaudeCliBin },
  codex: { envKey: 'CODEX_CLI_ENABLED', validate: validateCodexCliBin },
} as const;
type CliName = keyof typeof CLIS;
const CLI_NAMES = Object.keys(CLIS) as CliName[];

export interface SetupOptions {
  /** AI CLIs found on this machine. Defaults to a PATH lookup. */
  detectedClis?: readonly CliName[];
  envPath?: string;
  workdir?: string;
  coreDir?: string;
  /** Ask for a new bot token even though the env file already has one. */
  replaceToken?: boolean;
  /** Returns '' to leave a value for later. Omit for a non-interactive run. */
  ask?: (question: string, secret: boolean) => Promise<string>;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

export interface SetupResult {
  envPath: string;
  created: boolean;
  /** Discord keys still holding a placeholder. */
  missing: string[];
}

export function fillEnvTemplate(template: string, values: Record<string, string>): string {
  const left = new Map(Object.entries(values));
  const lines = template.replace(/(\r?\n)+$/, '').split(/\r?\n/).map((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (!key || !left.has(key)) return line;
    const value = left.get(key)!;
    left.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of left) lines.push(`${key}=${value}`);
  return `${lines.join('\n')}\n`;
}

function readEnvValue(text: string, key: string): string | undefined {
  return new RegExp(`^${key}=(.*?)\\r?$`, 'm').exec(text)?.[1];
}

async function promptDiscord(ask: NonNullable<SetupOptions['ask']>, log: (line: string) => void, fetchImpl?: typeof fetch) {
  const values: Record<string, string> = {};
  for (const [key, label] of PROMPTS) {
    const secret = key === 'DISCORD_BOT_TOKEN';
    for (;;) {
      const answer = (await ask(secret ? 'Discord bot token (ẩn khi gõ, Enter để điền sau): ' : `${label}${' (Enter để điền sau): '}`, secret)).trim();
      if (!answer) break;
      const valid = secret ? !/\s/.test(answer) : answer.split(',').every((id) => /^\d{15,22}$/.test(id.trim()));
      if (valid && secret) {
        try {
          return {
            [key]: answer,
            ...(await discoverDiscordValues({ token: answer, ask: (q) => ask(q, false), log, fetchImpl })),
          };
        } catch (err) {
          log(err instanceof Error ? err.message : String(err));
          if (err instanceof DiscordTokenError) continue;
          log('Không tự lấy được ID, hãy điền tay.');
        }
      }
      if (valid) {
        values[key] = answer;
        break;
      }
      log('Không phải ID 15-22 chữ số, nhập lại.');
    }
  }
  return values;
}

/** Looks the IDs up again with the token on file. Undefined when Discord no longer accepts it. */
async function discoverWithSavedToken(
  token: string,
  ask: NonNullable<SetupOptions['ask']>,
  log: (line: string) => void,
  fetchImpl?: typeof fetch,
): Promise<Record<string, string> | undefined> {
  try {
    return await discoverDiscordValues({ token, ask: (q) => ask(q, false), log, fetchImpl });
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    return err instanceof DiscordTokenError ? undefined : {};
  }
}

function detectClis(): CliName[] {
  return CLI_NAMES.filter((name) => {
    try {
      return Boolean(CLIS[name].validate(name, { checkExists: true }));
    } catch {
      return false;
    }
  });
}

async function chooseClis(options: SetupOptions, log: (line: string) => void): Promise<Record<string, string>> {
  const detected = options.detectedClis ?? detectClis();
  let chosen: readonly string[] = detected;
  while (options.ask) {
    const hint = detected.length ? `Enter = ${detected.join(',')}` : 'Enter để điền sau';
    const answer = (await options.ask(`AI CLI muốn dùng: agy, claude, codex, cách nhau bằng dấu phẩy (${hint}): `, false)).trim();
    if (!answer) break;
    const names = answer.toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (names.length > 0 && names.every((name) => name in CLIS)) {
      chosen = names;
      break;
    }
    log('Chỉ nhận agy, claude, codex, nhập lại.');
  }
  log(chosen.length
    ? 'AI CLI được bật: ' + chosen.join(', ')
    : 'Chưa bật AI CLI nào; đặt ít nhất một biến *_CLI_ENABLED=true trong file env.');
  return Object.fromEntries(CLI_NAMES.map((name) => [CLIS[name].envKey, String(chosen.includes(name))]));
}

/** The preset ships with its Claude groups off; without them `auto` never picks Claude. */
function enableClaudeGroups(presetText: string): string {
  const config = JSON.parse(presetText) as { groups: Record<string, { provider?: string; disabled?: boolean }> };
  for (const group of Object.values(config.groups)) {
    if (group.provider === 'claude-cli') group.disabled = false;
  }
  return `${JSON.stringify(config, null, 2)}\n`;
}

function prepareCore(coreDir: string, useClaude: boolean, log: (line: string) => void): void {
  const entry = path.join(coreDir, 'bin', 'the-core.ts');
  if (!fs.existsSync(entry)) {
    log('Không thấy core, bỏ qua preset định tuyến: ' + coreDir);
    return;
  }
  const local = path.join(coreDir, 'config', 'routing.local.json');
  const preset = path.join(coreDir, 'config', 'routing.preset.agy-claude.example.json');
  if (!fs.existsSync(local) && fs.existsSync(preset)) {
    const text = fs.readFileSync(preset, 'utf8');
    fs.writeFileSync(local, useClaude ? enableClaudeGroups(text) : text, { flag: 'wx' });
    log('Đã copy preset định tuyến: ' + local);
  }
  const rebuilt = spawnSync(process.execPath, [entry, 'memory', 'rebuild', '--json'], { cwd: coreDir, stdio: 'ignore' });
  if (rebuilt.status !== 0) log('Rebuild chỉ mục memory lỗi; chạy tay trong ' + coreDir);
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const home = os.homedir();
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  const envPath = path.resolve(options.envPath ?? path.join(configHome, 'the-assistant', 'the-assistant.env'));
  const fromRepo = path.relative(REPO_ROOT, envPath);
  if (!fromRepo.startsWith('..') && !path.isAbsolute(fromRepo)) throw new Error('File env chứa secret; hãy chọn đường dẫn ngoài repo.');

  const coreDir = path.resolve(options.coreDir ?? path.join(REPO_ROOT, '..', 'the-core'));
  const template = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');

  if (fs.existsSync(envPath)) {
    const current = fs.readFileSync(envPath, 'utf8');
    prepareCore(coreDir, readEnvValue(current, 'CLAUDE_CLI_ENABLED') === 'true', log);
    // A file made without a terminal, or a setup that stopped halfway, still holds template values: only those are filled in.
    const unfilled: string[] = PROMPTS.map(([key]) => key)
      .filter((key) => readEnvValue(current, key) === readEnvValue(template, key));
    if (options.ask && (unfilled.length > 0 || options.replaceToken)) {
      const askToken = options.replaceToken || unfilled.includes('DISCORD_BOT_TOKEN');
      let found = askToken ? undefined : await discoverWithSavedToken(readEnvValue(current, 'DISCORD_BOT_TOKEN') ?? '', options.ask, log, options.fetchImpl);
      // A new token may belong to a new app; the other values you already set stay.
      const writable = new Set(found ? unfilled : [...unfilled, 'DISCORD_BOT_TOKEN', 'DISCORD_APPLICATION_ID']);
      found ??= await promptDiscord(options.ask, log, options.fetchImpl);
      const values = Object.fromEntries(Object.entries(found).filter(([key]) => writable.has(key)));
      if (Object.keys(values).length > 0) {
        fs.writeFileSync(envPath, fillEnvTemplate(current, values), { mode: 0o600 });
        log('Đã điền phần Discord vào: ' + envPath);
      }
      return { envPath, created: false, missing: unfilled.filter((key) => !values[key]) };
    }
    log('File env đã có, giữ nguyên: ' + envPath);
    return { envPath, created: false, missing: unfilled };
  }

  const stateDir = path.join(home, '.local', 'share', 'the-assistant');
  const discord = options.ask ? await promptDiscord(options.ask, log, options.fetchImpl) : {};
  const clis = await chooseClis(options, log);
  prepareCore(coreDir, clis.CLAUDE_CLI_ENABLED === 'true', log);
  const workdir = path.resolve(options.workdir ?? path.join(REPO_ROOT, '..'));
  const values: Record<string, string> = {
    ...discord,
    ...clis,
    THE_ASSISTANT_DB_PATH: path.join(stateDir, 'data', 'the-assistant.sqlite'),
    THE_ASSISTANT_LOG_DIR: path.join(stateDir, 'logs'),
    THE_CORE_BIN: process.execPath,
    THE_CORE_ENTRY: path.join(coreDir, 'bin', 'the-core.ts'),
    THE_CORE_ROOT: coreDir,
    THE_ASSISTANT_WORKDIR: workdir,
  };
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(path.dirname(envPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(envPath, fillEnvTemplate(template, values), { mode: 0o600, flag: 'wx' });
  log('Đã tạo file env (quyền 600): ' + envPath);
  return { envPath, created: true, missing: PROMPTS.map(([key]) => key).filter((key) => !discord[key]) };
}

/** Terminal prompt that does not echo secrets. */
export function terminalAsk(): { ask: NonNullable<SetupOptions['ask']>; close: () => void } {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  return {
    ask: (question, secret) =>
      new Promise((resolve) => {
        muted = false;
        rl.question(question, (answer) => {
          if (secret) process.stdout.write('\n');
          muted = false;
          resolve(answer);
        });
        muted = secret;
      }),
    close: () => rl.close(),
  };
}

export function nextSteps(result: SetupResult): string[] {
  const windows = process.platform === 'win32';
  const agy = readEnvValue(fs.readFileSync(result.envPath, 'utf8'), 'AGY_CLI_ENABLED') === 'true';
  return [
    ...(result.missing.length ? ['Còn phải điền: ' + result.missing.join(', ')] : []),
    // The bot reads agy's file-based login, which a plain `agy login` does not write.
    ...(agy && !windows ? ['Đăng nhập agy cho bot (một lần):', '  AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login'] : []),
    'Bật bot:',
    windows
      ? `  node --env-file="${result.envPath}" bin/the-assistant.ts start`
      : `  bash "${path.join(REPO_ROOT, 'deploy', 'start.sh')}" "${result.envPath}"`,
  ];
}
