/** One-command onboarding: env file with absolute paths, routing preset, memory index. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { validateAgyCliBin, validateClaudeCliBin, validateCodexCliBin } from './policy/workdir.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Prompted values, in the order the Discord developer portal shows them. */
const PROMPTS = [
  ['DISCORD_APPLICATION_ID', 'Application ID'],
  ['DISCORD_BOT_TOKEN', ''],
  ['DISCORD_GUILD_ID', 'Server (guild) ID'],
  ['DISCORD_CHANNEL_ID', 'Channel ID'],
  ['DISCORD_ALLOWED_USER_IDS', 'Your Discord user ID'],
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
  /** Returns '' to leave a value for later. Omit for a non-interactive run. */
  ask?: (question: string, secret: boolean) => Promise<string>;
  log?: (line: string) => void;
}

export interface SetupResult {
  envPath: string;
  created: boolean;
  /** Discord keys still holding a placeholder in a newly created file. */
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

async function promptDiscord(ask: NonNullable<SetupOptions['ask']>, log: (line: string) => void) {
  const values: Record<string, string> = {};
  for (const [key, label] of PROMPTS) {
    const secret = key === 'DISCORD_BOT_TOKEN';
    for (;;) {
      const answer = (await ask(secret ? 'Discord bot token (hidden, Enter to fill in later): ' : `${label}${' (Enter to fill in later): '}`, secret)).trim();
      if (!answer) break;
      const valid = secret ? !/\s/.test(answer) : answer.split(',').every((id) => /^\d{15,22}$/.test(id.trim()));
      if (valid) {
        values[key] = answer;
        break;
      }
      log('Not a 15-22 digit ID, try again.');
    }
  }
  return values;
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

function prepareCore(coreDir: string, log: (line: string) => void): void {
  const entry = path.join(coreDir, 'bin', 'the-core.ts');
  if (!fs.existsSync(entry)) {
    log('antigravity core not found, skipped routing preset: ' + coreDir);
    return;
  }
  const local = path.join(coreDir, 'config', 'routing.local.json');
  const preset = path.join(coreDir, 'config', 'routing.preset.agy-claude.example.json');
  if (!fs.existsSync(local) && fs.existsSync(preset)) {
    fs.copyFileSync(preset, local, fs.constants.COPYFILE_EXCL);
    log('Copied routing preset: ' + local);
  }
  const rebuilt = spawnSync(process.execPath, [entry, 'memory', 'rebuild', '--json'], { cwd: coreDir, stdio: 'ignore' });
  if (rebuilt.status !== 0) log('Memory index rebuild failed; run it by hand in ' + coreDir);
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const home = os.homedir();
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
  const envPath = path.resolve(options.envPath ?? path.join(configHome, 'the-assistant', 'the-assistant.env'));
  const fromRepo = path.relative(REPO_ROOT, envPath);
  if (!fromRepo.startsWith('..') && !path.isAbsolute(fromRepo)) throw new Error('The env file holds a secret; choose a path outside the repository.');

  const coreDir = path.resolve(options.coreDir ?? path.join(REPO_ROOT, '..', 'the-core'));
  prepareCore(coreDir, log);

  if (fs.existsSync(envPath)) {
    log('Env file already exists, left untouched: ' + envPath);
    return { envPath, created: false, missing: [] };
  }

  const stateDir = path.join(home, '.local', 'share', 'the-assistant');
  const discord = options.ask ? await promptDiscord(options.ask, log) : {};
  const values: Record<string, string> = {
    ...discord,
    ...(await chooseClis(options, log)),
    THE_ASSISTANT_DB_PATH: path.join(stateDir, 'data', 'the-assistant.sqlite'),
    THE_ASSISTANT_LOG_DIR: path.join(stateDir, 'logs'),
    THE_CORE_BIN: process.execPath,
    THE_CORE_ENTRY: path.join(coreDir, 'bin', 'the-core.ts'),
    THE_CORE_ROOT: coreDir,
    THE_ASSISTANT_WORKDIR: path.resolve(options.workdir ?? path.join(REPO_ROOT, '..')),
  };
  const template = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
  fs.mkdirSync(path.dirname(envPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(envPath, fillEnvTemplate(template, values), { mode: 0o600, flag: 'wx' });
  log('Wrote env file (mode 600): ' + envPath);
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
  const run = `node --env-file="${result.envPath}" bin/the-assistant.ts`;
  return [
    ...(result.missing.length ? ['Still to fill in: ' + result.missing.join(', ')] : []),
    'Next:',
    `  ${run} check-env`,
    `  ${run} start`,
  ];
}
