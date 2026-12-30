/**
 * Finds commands that destroy or publish something outside the worktree (infrastructure, cluster,
 * database, package registry, GitHub). It reads the command as a shell would, so that a word inside
 * a search pattern or commit message is not mistaken for a command. It never runs anything.
 *
 * Static reading only: variables, aliases and script files are not expanded.
 */

interface Simple {
  words: string[];
  /** Text fed to stdin: heredocs, here-strings and `echo`/`printf` piped in. */
  stdin: string[];
  /** The previous command's output; a live reference, as its heredoc body is read later. */
  piped?: string[];
  /** Stdin redirected to a `{ … }` or `( … )` group that holds this command. */
  shared?: string[][];
}

const MAX_DEPTH = 6;
/** Substitutions nested in double quotes that are followed before giving up, to bound recursion. */
const MAX_NESTING = 50;

const SHELL_OPTION = '[abefhiklmnoprstuvxBCEHOPT]';
/** `-c`, also bundled with other shell options: `-lc`, `-ce`. */
export const SHELL_COMMAND_FLAG = new RegExp(`^-${SHELL_OPTION}*c${SHELL_OPTION}*$`);

/** Variables that choose which infrastructure, cluster, database, registry, account or shell init runs. */
const TARGET_ENV_RE = /^(?:HOME|XDG_CONFIG_HOME|BASH_ENV|ENV|ZDOTDIR|TF_WORKSPACE|TF_DATA_DIR|TF_CLI_CONFIG_FILE|KUBECONFIG|CONTAINER_HOST|PNPM_HOME|GITHUB_TOKEN|GITHUB_ENTERPRISE_TOKEN|GITHUB_HOST|GITHUB_API_URL|DATABASE_URL|NPM_TOKEN|NODE_AUTH_TOKEN)$|^(?:TF_VAR_|TF_CLI_ARGS|TG_|TERRAGRUNT_|KUBE_|HELM_|AWS_|ARM_|AZURE_|CLOUDSDK_|GOOGLE_|CLOUDFLARE_|WRANGLER_|VAULT_|PULUMI_|DOCKER_|COMPOSE_|PODMAN_|PG|MYSQL_|MARIADB_|SQLCMD|CLICKHOUSE_|COCKROACH_|GH_|YARN_|BUN_CONFIG_)/;

export function isTargetEnvVar(name: string): boolean {
  return TARGET_ENV_RE.test(name) || /^npm_config_/i.test(name);
}

interface ShellInvocation {
  scriptIndex: number;
  plain: boolean;
}

const PLAIN_LONG_SHELL_FLAGS = new Set(['--login', '--norc', '--noprofile', '--posix']);
const VALUE_LONG_SHELL_FLAGS = new Set(['--rcfile', '--init-file', '--emulate']);
const UNSAFE_SHELL_OPT_VALUES = new Set(['interactive', 'rcs', 'globalrcs']);

function parseShellInvocation(args: readonly string[], shell?: string): ShellInvocation {
  let hasC = false;
  let plain = true;
  let values = 0;
  let checkOptValue = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (values > 0) {
      if (checkOptValue && UNSAFE_SHELL_OPT_VALUES.has(arg.toLowerCase().replace(/_/g, ''))) plain = false;
      values--;
      if (values === 0) checkOptValue = false;
      continue;
    }
    if (arg === '--' || arg === '-') {
      return hasC ? { scriptIndex: i + 1, plain } : { scriptIndex: -1, plain: false };
    }
    if (arg.startsWith('--')) {
      if (VALUE_LONG_SHELL_FLAGS.has(arg)) values++;
      if (!PLAIN_LONG_SHELL_FLAGS.has(arg)) plain = false;
      continue;
    }
    if ((arg.startsWith('-') || arg.startsWith('+')) && arg.length > 1) {
      const minus = arg[0] === '-';
      if (shell === 'zsh') {
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j]!;
          if (ch === 'o' || ch === 'O') {
            if (j === arg.length - 1) {
              values++;
              checkOptValue = true;
            } else if (UNSAFE_SHELL_OPT_VALUES.has(arg.slice(j + 1).toLowerCase().replace(/_/g, ''))) {
              plain = false;
            }
            break;
          }
          if (minus && ch === 'c') hasC = true;
          if (ch === 'i') plain = false;
        }
      } else {
        const flags = arg.slice(1);
        if (minus && SHELL_COMMAND_FLAG.test(arg)) hasC = true;
        else if (!/^[abefhiklmnoprstuvxBCEHOPT]+$/.test(flags)) plain = false;
        if (flags.includes('i')) plain = false;
        const oCount = flags.replace(/[^oO]/g, '').length;
        if (oCount > 0) {
          values += oCount;
          checkOptValue = true;
        }
      }
      continue;
    }
    return hasC ? { scriptIndex: i, plain } : { scriptIndex: -1, plain: false };
  }
  return hasC ? { scriptIndex: args.length, plain } : { scriptIndex: -1, plain: false };
}

/** Where the `-c` script sits in a shell's arguments: -1 without `-c`, `args.length` when missing. */
export function shellScriptIndex(args: readonly string[], shell?: string): number {
  return parseShellInvocation(args, shell).scriptIndex;
}

/** The script a shell runs for `-c`, or undefined when there is no such flag. */
export function shellScript(args: readonly string[], shell?: string): string | undefined {
  const at = shellScriptIndex(args, shell);
  return at < 0 ? undefined : args[at] ?? '';
}

const ANSI_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
};

/** Decodes the inside of `$'…'`. */
function ansiC(text: string): string {
  return text.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g,
    (match, hex, u4, u8, octal, other: string | undefined) => {
      if (other !== undefined) return ANSI_ESCAPES[other] ?? ('\\\'"?'.includes(other) ? other : match);
      const code = octal !== undefined ? parseInt(octal, 8) : parseInt(hex ?? u4 ?? u8, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
}

/** Index of the last `)` of the `(( … ))` opening at `at`, or -1 when those are two subshells. */
function arithmeticEnd(source: string, at: number): number {
  let level = 0;
  for (let i = at; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') {
      for (i++; i < source.length && source[i] !== ch; i++) if (ch === '"' && source[i] === '\\') i++;
    } else if (ch === '(') level++;
    else if (ch === ')' && --level === 1) return source[i + 1] === ')' ? i + 1 : -1;
  }
  return -1;
}

/** `<<WORD`, `<<-WORD`: the delimiter word may be quoted in parts, `E'O'F`, and have any length. */
const HEREDOC_RE = /<<(-?)[ \t]*((?:\$?'[^'\n]*'|"(?:\\.|[^"\\\n])*"|\\.|[^\s;&|()<>'"\\$]|\$(?!'))+)/y;

/** The line that ends a heredoc: the delimiter word without its quoting. */
function unquoteDelimiter(word: string): string {
  return word.replace(
    /\$?'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
    (_match, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? escaped!,
  );
}

/**
 * Index of the `)` closing the `(` at `at` as the shell reads it: quoted text, comments, heredoc bodies
 * and substitutions inside double quotes are skipped. -1 when it never closes.
 */
function quoteAwareEnd(source: string, at: number, nesting = 0): number {
  if (nesting > MAX_NESTING) return -1;
  let level = 0;
  let arithmetic = -1;
  const delimiters: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (let i = at; i < source.length; i++) {
    const ch = source[i]!;
    if (
      ch === '('
      && source[i + 1] === '('
      && i > arithmetic
      && (source[i - 1] === '$' || /^[\s;&|(\n]?$/.test(source[i - 1] ?? ''))
    ) {
      arithmetic = arithmeticEnd(source, i);
    }
    if (ch === '\\') i++;
    else if (ch === '$' && source[i + 1] === "'") {
      for (i += 2; i < source.length && source[i] !== "'"; i++) if (source[i] === '\\') i++;
    } else if (ch === "'") {
      i = source.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (ch === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === '\\') i++;
        else if (source[i] === '$' && source[i + 1] === '(') {
          i = quoteAwareEnd(source, i + 1, nesting + 1);
          if (i < 0) return -1;
        }
      }
    } else if (ch === '#' && /^[\s;&|()]?$/.test(source[i - 1] ?? '')) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
    } else if (ch === '<' && source[i - 1] !== '<' && i > arithmetic) {
      HEREDOC_RE.lastIndex = i;
      const heredoc = HEREDOC_RE.exec(source);
      if (heredoc) {
        delimiters.push({ delimiter: unquoteDelimiter(heredoc[2]!), stripTabs: heredoc[1] === '-' });
        i += heredoc[0].length - 1;
      }
    } else if (ch === '\n') {
      for (const { delimiter, stripTabs } of delimiters.splice(0)) {
        while (i + 1 < source.length) {
          const end = source.indexOf('\n', i + 1);
          const stop = end < 0 ? source.length : end;
          const line = source.slice(i + 1, stop).replace(/\r$/, '');
          i = stop;
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
        }
      }
    } else if (ch === '(') level++;
    else if (ch === ')' && --level === 0) return i;
  }
  return -1;
}

/** Splits a shell command line into simple commands. Substitutions are returned as commands too. */
function parse(source: string, depth: number): Simple[] {
  const out: Simple[] = [];
  let current: Simple = { words: [], stdin: [] };
  let word: string | null = null;
  /** What the next word is: a redirect target (dropped), a here-string, or a heredoc delimiter. */
  let expect: '' | 'redirect' | 'herestring' | 'heredoc' | 'heredoc-strip' = '';
  const heredocs: Array<{ delimiter: string; owner: Simple; literal: boolean; stripTabs: boolean }> = [];
  /** Whether the current word was quoted: a quoted heredoc delimiter makes its body plain text. */
  let quoted = false;
  let piped: string[] | undefined;
  let i = 0;
  /** Inside `(( … ))`, `<<` and `>` are operators, not redirects that would swallow later lines. */
  let arithmetic = -1;
  /** Where each open group starts in `out`, and the group that just closed, which a redirect applies to. */
  const groups: number[] = [];
  let closed: { from: number; to: number } | null = null;

  const endWord = (): void => {
    const literal = quoted;
    quoted = false;
    if (word === null) return;
    if (expect === 'herestring') current.stdin.push(word);
    else if (expect === 'heredoc' || expect === 'heredoc-strip') {
      heredocs.push({ delimiter: word, owner: current, literal, stripTabs: expect === 'heredoc-strip' });
    }
    else if (expect === '') current.words.push(word);
    expect = '';
    word = null;
  };
  const endCommand = (pipe = false): void => {
    endWord();
    expect = '';
    const done = current;
    current = { words: [], stdin: [] };
    if (done.words.length === 0) return;
    done.piped = piped;
    out.push(done);
    piped = undefined;
    if (pipe) {
      const name = basename(done.words[0]!);
      if (name === 'echo' || name === 'printf') piped = [done.words.slice(1).join(' ')];
      else if (name === 'cat' || name === 'tee') {
        // Its own heredoc is read later; without one it hands on what was piped into it.
        const ownInput = done.stdin.length > 0 || heredocs.some((h) => h.owner === done);
        piped = ownInput ? done.stdin : done.piped;
      }
    }
  };
  const nested = (inner: string): void => {
    if (depth < MAX_DEPTH) out.push(...parse(inner, depth + 1));
  };
  /** Reads `$( … )` or a backtick pair at `at`; returns where it ends, or -1 when neither starts there. */
  const substitutionAt = (text: string, at: number): number => {
    if (text[at] === '`') {
      const end = text.indexOf('`', at + 1);
      const stop = end < 0 ? text.length : end;
      nested(text.slice(at + 1, stop));
      return stop;
    }
    if (text[at] !== '$' || text[at + 1] !== '(') return -1;
    const end = quoteAwareEnd(text, at + 1);
    if (end >= 0) {
      nested(text.slice(at + 2, end));
      return end;
    }
    // It never closes when read with its quotes (an apostrophe in a heredoc body): count parentheses
    // only, so that what follows is not swallowed.
    let level = 0;
    let j = at + 1;
    for (; j < text.length; j++) {
      if (text[j] === '(') level++;
      else if (text[j] === ')' && --level === 0) break;
    }
    nested(text.slice(at + 2, j));
    return j;
  };
  const substitution = (): boolean => {
    const end = substitutionAt(source, i);
    if (end >= 0) i = end;
    return end >= 0;
  };
  /** Runs the substitutions in text the shell expands but does not split: `${…}`, heredoc bodies. */
  const expansions = (text: string): void => {
    for (let at = 0; at < text.length; at++) {
      if (text[at] === '\\') at++;
      else at = Math.max(at, substitutionAt(text, at));
    }
  };
  /** Reads `${ … }` whole, so its braces do not split the command it is part of. */
  const parameter = (): boolean => {
    if (source[i] !== '$' || source[i + 1] !== '{') return false;
    let level = 0;
    let j = i + 1;
    for (; j < source.length; j++) {
      if (source[j] === '{') level++;
      else if (source[j] === '}' && --level === 0) break;
    }
    expansions(source.slice(i + 2, j));
    word = (word ?? '') + source.slice(i, j + 1);
    i = j;
    return true;
  };
  /** `{` and `}` group commands only when they stand alone; otherwise they are part of a word. */
  const groupBrace = (): boolean =>
    (source[i] === '{' || source[i] === '}') && word === null && /^[\s;&|)<>]?$/.test(source[i + 1] ?? '');

  for (; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '(' && source[i + 1] === '(' && word === null && i > arithmetic) arithmetic = arithmeticEnd(source, i);
    if (ch === '$' && source[i + 1] === "'") {
      quoted = true;
      let end = i + 2;
      while (end < source.length && source[end] !== "'") end += source[end] === '\\' ? 2 : 1;
      word = (word ?? '') + ansiC(source.slice(i + 2, end));
      i = end;
    } else if (ch === '$' && source[i + 1] === '"') {
      continue; // `$"…"` is a translated string: read it as a plain double-quoted one.
    } else if (ch === "'") {
      quoted = true;
      const end = source.indexOf("'", i + 1);
      const stop = end < 0 ? source.length : end;
      word = (word ?? '') + source.slice(i + 1, stop);
      i = stop;
    } else if (ch === '"') {
      quoted = true;
      word ??= '';
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === '\\' && /["\\$`\n]/.test(source[i + 1] ?? '')) word += source[++i];
        else if (!substitution()) word += source[i];
      }
    } else if (ch === '\\') {
      quoted = true;
      const next = source[++i] ?? '';
      if (next !== '\n') word = (word ?? '') + next;
    } else if (parameter()) {
      continue;
    } else if (substitution()) {
      word ??= '';
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '#' && word === null) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
    } else if (ch === '\n') {
      endCommand();
      closed = null;
      // Heredoc bodies start on the line after the one that declared them.
      for (const { delimiter, owner, literal, stripTabs } of heredocs.splice(0)) {
        const lines: string[] = [];
        while (i + 1 < source.length) {
          const end = source.indexOf('\n', i + 1);
          const stop = end < 0 ? source.length : end;
          const line = source.slice(i + 1, stop);
          i = stop;
          const normalized = line.replace(/\r$/, '');
          if ((stripTabs ? normalized.replace(/^\t+/, '') : normalized) === delimiter) break;
          lines.push(line);
        }
        const body = lines.join('\n');
        if (!literal) expansions(body);
        owner.stdin.push(body);
      }
    } else if ((ch === '<' || ch === '>') && i > arithmetic) {
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      if (closed && ch === '<' && current.words.length === 0) {
        for (const member of out.slice(closed.from, closed.to)) (member.shared ??= []).push(current.stdin);
      }
      if (source.startsWith('<<<', i)) {
        expect = 'herestring';
        i += 2;
      } else if (source.startsWith('<<', i)) {
        const strip = source[i + 2] === '-';
        expect = strip ? 'heredoc-strip' : 'heredoc';
        i += strip ? 2 : 1;
      } else {
        expect = 'redirect';
        if (source[i + 1] === '>' || source[i + 1] === '&') i++;
      }
    } else if (ch === '|') {
      const or = source[i + 1] === '|';
      if (or) i++;
      endCommand(!or);
      closed = null;
    } else if (/[;&()]/.test(ch) || groupBrace()) {
      endCommand();
      if (ch === '(' || ch === '{') groups.push(out.length);
      closed = ch === ')' || ch === '}' ? { from: groups.pop() ?? out.length, to: out.length } : null;
    } else {
      word = (word ?? '') + ch;
    }
  }
  endCommand();
  return out;
}

/** Programs agy and codex need a PATH shim for, or the gate never sees the call. */
export const DESTRUCTIVE_SHIMS = [
  'terraform', 'tofu', 'terragrunt', 'kubectl', 'oc', 'helm', 'docker', 'podman', 'docker-compose',
  'podman-compose', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'gh', 'psql', 'sqlite3', 'sqlite',
  'mysql', 'mariadb', 'duckdb', 'clickhouse', 'clickhouse-client', 'cockroach', 'sqlcmd', 'wrangler',
  'dropdb', 'dropuser', 'mysqladmin',
] as const;

const basename = (value: string): string => value.slice(value.lastIndexOf('/') + 1);

/** The program a word runs: a package runner may pin a version, `npx wrangler@latest`, `npm@10`. */
const programName = (value: string): string => basename(value).replace(/(?<=.)@.*$/, '');

/** Quotes one argv entry, so that the joined line reads back as the same arguments. */
export function quoteArg(arg: string): string {
  if (/^[\w./:=@%+,-]+$/.test(arg)) return arg;
  return arg.includes("'") ? `"${arg.replace(/["\\$`]/g, '\\$&')}"` : `'${arg}'`;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SQL_CLIENTS = new Set([
  'psql', 'sqlite3', 'sqlite', 'mysql', 'mariadb', 'duckdb', 'clickhouse', 'clickhouse-client',
  'cockroach', 'sqlcmd', 'wrangler',
]);
/** Programs that run another program named later in their own arguments. */
const WRAPPERS = new Set([
  'env', 'xargs', 'sudo', 'doas', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'stdbuf', 'setsid',
  'command', 'exec', 'builtin', 'flock', 'watch', 'parallel', 'npx', 'bunx', 'su', 'ssh',
  'runuser', 'chroot', 'systemd-run', 'unbuffer',
]);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
const TARGETS = new Set([
  ...SHELLS, ...SQL_CLIENTS, 'eval', 'terraform', 'tofu', 'terragrunt', 'kubectl', 'oc', 'helm',
  'docker', 'podman', 'docker-compose', 'podman-compose', 'npm', 'pnpm', 'yarn', 'bun', 'gh',
  'dropdb', 'dropuser', 'mysqladmin',
]);
/** Where a wrapper's scan starts reading again: programs, and wrappers that take a command string. */
const SCANNED = new Set([...TARGETS, 'ssh', 'su', 'runuser', 'env', 'flock', 'watch', 'npx', 'parallel']);

/** Drops flags, and the value of the listed ones, leaving subcommands and operands in order. */
function positionals(args: string[], valueFlags: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) kept.push(arg);
    else if (valueFlags.has(arg)) i++;
  }
  return kept;
}

const KUBE_FLAGS = new Set([
  '-n', '--namespace', '--context', '--kube-context', '--kubeconfig', '--cluster', '--user', '-s',
  '--server', '--token', '--as', '--as-group', '--as-uid', '--request-timeout', '-v',
  '--certificate-authority', '--client-certificate', '--client-key', '--tls-server-name', '--cache-dir',
  '--username', '--password', '--profile', '--profile-output', '--log-flush-frequency', '--vmodule',
  '--kube-apiserver', '--kube-token', '--kube-ca-file', '--kube-as-user', '--kube-as-group',
  '--kube-tls-server-name', '--registry-config', '--repository-config', '--repository-cache',
  '--burst-limit', '--qps',
]);
const DOCKER_FLAGS = new Set([
  '-H', '--host', '--context', '-c', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
]);
/** Flags whose value must not be read as a subcommand, `--binding list` or `--namespace-id x`. */
const WRANGLER_FLAGS = new Set([
  '-c', '--config', '-e', '--env', '--cwd', '--env-file', '--namespace-id', '--binding', '--name',
  '--project-name', '--persist-to', '--jurisdiction', '-J',
]);
const WRANGLER_SAFE_VERBS = new Set([
  'get', 'put', 'list', 'info', 'create', 'add', 'set', 'update', 'deploy', 'dev', 'tail',
  'login', 'logout', 'whoami', 'init', 'generate', 'types', 'execute', 'export', 'upload',
  'download', 'view', 'describe', 'rename', 'push', 'pull', 'build', 'check', 'status',
  'logs', 'help',
]);
const TERRAGRUNT_FLAGS = new Set([
  '--working-dir', '--config', '--tf-path', '--download-dir', '--source', '--source-map',
  '--log-level', '--log-format', '--log-custom-format', '--iam-role',
  '--iam-assume-role-duration', '--iam-assume-role-session-name', '--iam-web-identity-token',
  '--queue-include-dir', '--queue-exclude-dir', '--queue-include-units-reading',
  '--queue-excludes-file', '--parallelism', '--provider-cache-dir',
  '--provider-cache-hostname', '--provider-cache-port', '--provider-cache-token',
  '--provider-cache-registry-names', '--feature', '--auth-provider-cmd', '--out-dir',
  '--json-out-dir', '--experiment', '--graph-root', '--filter', '--filter-file',
  '--units-that-include', '--tf-cli-args',
  '--terragrunt-working-dir', '--terragrunt-config', '--terragrunt-tfpath',
  '--terragrunt-download-dir', '--terragrunt-source', '--terragrunt-source-map',
  '--terragrunt-log-level', '--terragrunt-log-format', '--terragrunt-log-custom-format',
  '--terragrunt-iam-role', '--terragrunt-iam-assume-role-duration',
  '--terragrunt-iam-assume-role-session-name', '--terragrunt-iam-web-identity-token',
  '--terragrunt-include-dir', '--terragrunt-exclude-dir', '--terragrunt-excludes-file',
  '--terragrunt-parallelism', '--terragrunt-modules-that-include',
  '--terragrunt-units-that-include', '--terragrunt-provider-cache-dir',
  '--terragrunt-provider-cache-hostname', '--terragrunt-provider-cache-port',
  '--terragrunt-provider-cache-token', '--terragrunt-provider-cache-registry-names',
  '--terragrunt-feature', '--terragrunt-auth-provider-cmd', '--terragrunt-out-dir',
  '--terragrunt-json-out-dir', '--terragrunt-experiment', '--terragrunt-graph-root',
]);
const COMPOSE_FLAGS = new Set([
  '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile',
  '--ansi', '--progress', '--parallel',
]);
const PACKAGE_FLAGS = new Set([
  '--registry', '--tag', '--access', '--otp', '--userconfig', '--prefix', '--cache', '--loglevel',
  '--workspace', '-C', '--dir', '--filter', '-F', '--cwd', '--scope', '--auth-type', '--globalconfig',
  '--publish-branch',
]);
/** `-w <name>` picks a workspace in npm; in pnpm it is the value-less `--workspace-root`. */
const NPM_FLAGS = new Set([...PACKAGE_FLAGS, '-w']);
const GH_FLAGS = new Set(['-R', '--repo', '--hostname']);

/**
 * True when SQL text drops or truncates something, or deletes rows without a WHERE clause. Dialects
 * disagree on whether `\'` and `\"` end a string, so each reading is checked.
 */
function destructiveSql(sql: string): boolean {
  if (destructiveStatements(sql, SQL_TOKEN_RE)) return true;
  return sql.includes('\\')
    && [SQL_ESCAPED_TOKEN_RE, SQL_ALL_ESCAPED_TOKEN_RE].some((re) => destructiveStatements(sql, re));
}

const SQL_TOKEN_RE = /\$([A-Za-z_]\w*)?\$([\s\S]*?)\$\1\$|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|--[^\n]*|\/\*[\s\S]*?\*\//g;
const SQL_ESCAPED_TOKEN_RE = new RegExp(SQL_TOKEN_RE.source.replace("'(?:[^']|'')*'", "'(?:\\\\[\\s\\S]|[^'\\\\]|'')*'"), 'g');
/** MySQL also escapes inside double quotes. */
const SQL_ALL_ESCAPED_TOKEN_RE = new RegExp(
  SQL_ESCAPED_TOKEN_RE.source.replace('"(?:[^"]|"")*"', '"(?:\\\\[\\s\\S]|[^"\\\\]|"")*"'), 'g');

function sqlCode(sql: string, tokens: RegExp): string {
  return sql.replace(
    tokens,
    (token: string, _tag: string | undefined, body: string | undefined) => {
      // A dollar-quoted body is often code (`DO $$ … $$`): keep it, but its quotes must pair up inside it.
      if (body !== undefined) return ` ${sqlCode(body, tokens)} `;
      return token[0] === '"' ? '"_"' : token[0] === '`' ? '`_`' : ' ';
    },
  );
}

function destructiveStatements(sql: string, tokens: RegExp): boolean {
  // String literals and comments are removed first: their words are data, not statements.
  // Quoted identifiers stay as placeholders so quotes inside them cannot open a fake literal.
  const code = sqlCode(sql, tokens);
  return code.split(';').some(
    (statement) =>
      /\balter\s+table\b[\s\S]*\bdrop\s+(?!not\b|default\b|identity\b|expression\b)/i.test(statement) ||
      /\b(drop\s+(?:(?:temporary|temp|foreign)\s+)?(table|tablespace|procedure|owned\s+by|database|schema|view|materialized\s+view|index|sequence|type|role|user|trigger|function|extension|column)|truncate(\s+table)?\s+["`\w[])/i.test(statement)
      || (/\bdelete\s+from\b/i.test(statement) && !/\bwhere\b/i.test(statement)),
  );
}

function destructiveWrangler(args: string[]): boolean {
  const words: string[] = [];
  /** Indexes of words that may be the value of a flag not listed, `--profile dev`. */
  const maybeValues = new Set<number>();
  let afterFlag = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) {
      if (afterFlag) maybeValues.add(words.length);
      words.push(arg);
      afterFlag = false;
    } else if (WRANGLER_FLAGS.has(arg) && !(arg === '-J' && /^delete(-vectors)?$/.test(args[i + 1] ?? ''))) {
      // `-J` takes a value on r2 commands only; elsewhere it is a switch, so `delete` is never skipped.
      i++;
      afterFlag = false;
    } else {
      afterFlag = !arg.includes('=');
    }
  }
  // Only the Worker `delete` command is known to take `--dry-run`.
  if (words[0] === 'delete' && dryRun(args) === 'true') return false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (WRANGLER_SAFE_VERBS.has(word) && !maybeValues.has(i)) return false;
    if (word === 'delete' || word === 'delete-vectors') return true;
    if (word === 'remove' && i >= 2) return true;
  }
  return false;
}

/**
 * The value of the last dry-run flag before `--`; a bare `--dry-run` reads as `true`. Undefined when
 * there is none. `--dry-run false` counts as false, as npm reads it that way.
 */
function dryRun(args: string[]): string | undefined {
  let value: string | undefined;
  const end = args.indexOf('--');
  for (let i = 0; i < (end < 0 ? args.length : end); i++) {
    const arg = args[i]!;
    if (arg === '--no-dry-run') value = 'false';
    else if (arg === '--dry-run') value = args[i + 1] === 'false' ? 'false' : 'true';
    else if (arg.startsWith('--dry-run=')) value = arg.slice(10);
  }
  return value;
}

function destructiveProgram(name: string, args: string[]): boolean {
  switch (name) {
    case 'terraform':
    case 'tofu':
    case 'terragrunt': {
      const words = positionals(args, name === 'terragrunt' ? TERRAGRUNT_FLAGS : new Set());
      const wrapped = words[0] === 'run-all' || (name === 'terragrunt' && words[0] === 'run');
      const verb = words[wrapped ? 1 : 0];
      return verb === 'destroy' || verb === 'apply';
    }
    case 'kubectl':
    case 'oc': {
      const verb = positionals(args, KUBE_FLAGS)[0];
      return (verb === 'delete' || verb === 'drain') && !/^(client|server)$/.test(dryRun(args) ?? '');
    }
    case 'helm':
      return ['uninstall', 'delete', 'del', 'un'].includes(positionals(args, KUBE_FLAGS)[0] ?? '');
    case 'docker':
    case 'podman': {
      const [first, second] = positionals(args, DOCKER_FLAGS);
      if (first === 'compose') return destructiveCompose(args.slice(args.indexOf('compose') + 1));
      return second === 'prune' || (first === 'volume' && (second === 'rm' || second === 'remove'));
    }
    case 'docker-compose':
    case 'podman-compose':
      return destructiveCompose(args);
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun': {
      const words = positionals(args, name === 'npm' ? NPM_FLAGS : PACKAGE_FLAGS);
      if (words[0] === 'npm') words.shift(); // yarn npm publish
      if (name === 'pnpm' && ['recursive', 'multi', 'm'].includes(words[0] ?? '')) words.shift();
      if (words[0] === 'workspace') words.splice(0, 2); // yarn workspace <name> publish
      if (words[0] === 'workspaces' && words[1] === 'foreach') return words.includes('publish');
      if (words[0] === 'publish') return name === 'yarn' || dryRun(args) !== 'true';
      return words[0] === 'unpublish';
    }
    case 'gh': {
      const [group, verb] = positionals(args, GH_FLAGS);
      if (group === 'pr') return verb === 'merge';
      if (group === 'repo') return verb === 'delete';
      if (group === 'release') return verb === 'delete' || verb === 'delete-asset';
      return group === 'api' && args.some((arg, i) =>
        /^(-X|--method=)=?delete$/i.test(arg)
        || ((arg === '-X' || arg === '--method') && /^delete$/i.test(args[i + 1] ?? '')));
    }
    case 'dropdb':
    case 'dropuser':
      return true;
    case 'mysqladmin':
      return args.includes('drop');
    default:
      return false;
  }
}

function destructiveCompose(args: string[]): boolean {
  const verb = positionals(args, COMPOSE_FLAGS)[0];
  if (verb === 'rm') return args.some((a) => a === '--volumes' || /^-[a-z]*v/.test(a));
  return verb === 'down' && args.some((a) => a === '--volumes' || /^--volumes=(?!false)/.test(a) || /^-[a-z]*v[a-z]*$/.test(a));
}

/** The command lines `env -S`, `flock -c`, `su -c` and `parallel` take as a single argument. */
function commandStrings(name: string, args: string[]): string[] {
  if (name === 'env') {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const match = /^(?:-[a-zA-Z0-9]*?S|--split-string(?:=|$))([\s\S]*)$/.exec(arg);
      // The split words are followed by the rest of env's own arguments.
      if (match) return [[match[1], ...args.slice(i + 1)].filter(Boolean).join(' ')];
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') i++;
      // Past the program name the flags are that program's, not env's.
      else if (!arg.startsWith('-') && !ASSIGNMENT_RE.test(arg)) break;
    }
    return [];
  }
  if (name === 'flock') {
    // `-c` follows the lock file directly; later on it belongs to the program being run.
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === '-c' || arg === '--command') return [args[i + 1] ?? ''];
      if (arg.startsWith('--command=')) return [arg.slice(10)];
      if (['-w', '--timeout', '--wait', '-E', '--conflict-exit-code'].includes(arg)) i++;
      else if (!arg.startsWith('-') && !['-c', '--command'].includes(args[i + 1] ?? '')
        && !args[i + 1]?.startsWith('--command=')) break;
    }
    return [];
  }
  // `su -c"…"`, `runuser -c"…"`, `ssh host "…"` and `parallel "…"` carry a whole command line in one argument.
  const attached = name === 'su' || name === 'runuser' ? /^(?:-[a-zA-Z]*?c|--(?:session-)?command=)/ : undefined;
  if (!['su', 'runuser', 'ssh', 'watch', 'parallel'].includes(name)) return [];
  return args.map((a) => (attached ? a.replace(attached, '') : a)).filter((a) => /\s/.test(a));
}

/** ssh options that take a value, attached (`-p22`) or as the next word. */
const SSH_VALUE_FLAGS = 'BbcDEeFIiJLlmOoPpQRSWw';

/** Whether ssh names a host and no command, so the remote shell reads its script from stdin. */
function sshReadsScript(args: string[]): boolean {
  let operands = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) operands++;
    else {
      const at = [...arg].findIndex((ch, j) => j > 0 && SSH_VALUE_FLAGS.includes(ch));
      if (at === arg.length - 1 && at > 0) i++;
    }
  }
  return operands === 1;
}

/**
 * `scanned` marks a suffix an outer wrapper scan already reached: that scan visits every position, so
 * scanning it again only multiplies the work.
 */
function destructiveSimple(
  { words, stdin: own, piped = [], shared = [] }: Simple,
  depth: number,
  seen: Set<string>,
  scanned = false,
): boolean {
  const stdin = [...own, ...piped, ...shared.flat()];
  let start = 0;
  while (start < words.length && (/^[A-Za-z_]\w*\+?=/.test(words[start]!) || KEYWORDS.has(words[start]!))) start++;
  if (start >= words.length) return false;
  const name = programName(words[start]!);
  const args = words.slice(start + 1);
  const recurse = (text: string): boolean => depth < MAX_DEPTH && inspect(text, depth + 1, seen);
  /** For a command line rather than a script: what it runs still reads this command's stdin. */
  const recurseLine = (text: string): boolean => depth < MAX_DEPTH && inspect(text, depth + 1, seen, stdin);

  if (SHELLS.has(name)) {
    const script = shellScript(args, name);
    return script === undefined ? stdin.some(recurse) : recurseLine(script);
  }
  if (name === 'eval') return recurseLine(args.join(' '));
  if (name === 'command' && /^-[a-zA-Z]*[vV]/.test(args[0] ?? '')) return false; // a lookup
  const runInner = (rest: string[]): boolean => {
    if (scanned) return false;
    for (let i = 0; i < rest.length; i++) {
      if (SCANNED.has(programName(rest[i]!)) && destructiveSimple({ words: rest.slice(i), stdin }, depth, seen, true)) {
        return true;
      }
    }
    return false;
  };
  if (name === 'find') {
    return args.some((a, at) => /^-(exec|ok)(dir)?$/.test(a) && runInner(args.slice(at + 1)));
  }

  // `npm exec`, `npm x`, `bun x` and `npx` run another program, or a command line given to `-c`.
  const verb = name === 'npm' || name === 'bun'
    ? positionals(args, name === 'npm' ? NPM_FLAGS : PACKAGE_FLAGS)[0]
    : undefined;
  const execs = verb === 'x' || (name === 'npm' && verb === 'exec');
  if (execs || name === 'npx') {
    const call = args.findIndex((a) => a === '-c' || a === '--call');
    const line = call >= 0 ? args[call + 1] : args.find((a) => a.startsWith('--call='))?.slice(7);
    if (line !== undefined && recurse(line)) return true;
    if (execs && runInner(args.slice(args.indexOf(verb!) + 1))) return true;
  }

  if (commandStrings(name, args).some(recurseLine)) return true;
  if (name === 'ssh' && sshReadsScript(args) && stdin.some(recurse)) return true;

  // pnpm, yarn and bun also start an installed CLI directly: `pnpm terraform destroy`.
  if (name === 'pnpm' || name === 'yarn' || name === 'bun') {
    // Shell mode is pnpm's own flag: it sits before the command line that `exec` or `dlx` takes.
    const verbAt = args.findIndex((a) => a === 'exec' || a === 'dlx');
    let own = verbAt + 1;
    while (args[own]?.startsWith('-')) own++;
    const shellMode = name === 'pnpm' && verbAt >= 0
      && args.slice(0, own).some((a) => a === '-c' || a === '--shell-mode');
    if (shellMode && args.some((a) => /\s/.test(a) && recurse(a))) return true;
    if (runInner(args)) return true;
  }

  // A program run by a wrapper, or inside a container or pod.
  const runsInside = ['docker', 'podman', 'kubectl', 'oc', 'docker-compose', 'podman-compose', 'pnpm', 'yarn'].includes(name)
    ? args.findIndex((a) => a === 'exec' || a === 'run' || a === 'dlx')
    : -1;
  if (WRAPPERS.has(name) || runsInside >= 0) {
    const rest = args.slice(runsInside + 1);
    if (runInner(rest)) return true;
    if (WRAPPERS.has(name)) return false;
  }

  // `wrangler delete`, `d1 delete`, `r2 bucket delete`, `r2 bucket notification delete`, etc.
  if (name === 'wrangler' && destructiveWrangler(args)) return true;

  if (SQL_CLIENTS.has(name)) {
    // Each argument is read on its own; `--command=…` and `-e…` carry the SQL after the flag.
    return [...args.map((a) => a.replace(/^(--(command|execute|query)=|-[ceqQ](?=\S*\s))/, '')), ...stdin]
      .some(destructiveSql);
  }
  return destructiveProgram(name, args);
}

/** `seen` skips text already read at this depth: a hit there would have ended the whole check. */
function inspect(command: string, depth: number, seen: Set<string>, stdin: string[] = []): boolean {
  const key = [depth, command, ...stdin].join('\0');
  if (seen.has(key)) return false;
  seen.add(key);
  return parse(command, depth).some((simple) => destructiveSimple({ ...simple, stdin: [...simple.stdin, ...stdin] }, depth, seen));
}

export function isDestructiveCommand(command: string): boolean {
  return inspect(command, 0, new Set());
}

/** Builtins that alter cwd, env or shell state for later commands on the same line. */
const CONTEXT_CHANGERS = new Set([
  'cd', 'pushd', 'popd', 'chdir', 'export', 'unset', 'source', '.', 'eval', 'alias', 'set', 'shopt',
  'declare', 'typeset', 'readonly', 'local', 'builtin', 'read', 'mapfile', 'readarray',
]);

/** `set -euo pipefail` only changes how failures are reported, not what a later command does. */
function harmlessSet(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (/^[-+][eEux]+$/.test(args[i]!)) continue;
    if (!/^[-+][eEux]*o$/.test(args[i]!) || !/^(pipefail|errexit|nounset|xtrace|errtrace)$/.test(args[++i] ?? '')) {
      return false;
    }
  }
  return true;
}

function changesContext(words: readonly string[]): boolean {
  let start = 0;
  while (basename(words[start] ?? '') === 'command') {
    start++;
    while (words[start] === '-p' || words[start] === '--') start++;
  }
  const name = basename(words[start] ?? '');
  const args = words.slice(start + 1);
  if (name === 'printf') return args[0]?.startsWith('-v') === true;
  if (name === 'set') return !harmlessSet(args);
  return CONTEXT_CHANGERS.has(name);
}

/**
 * Assignments that make an inner command a different action. `PATH` counts only when the line sets it:
 * a login shell rewrites it, so hashing it would ask again for every inner call.
 */
const retargets = (name: string): boolean => name === 'PATH' || isTargetEnvVar(name);

/** Programs that pass their arguments on unchanged, so approving the line covers the inner program. */
const PASS_THROUGH = new Set(['env', 'nohup', 'nice', 'time', 'timeout', 'stdbuf', 'setsid', 'command', 'exec']);

const ASSIGNMENT_RE = /^([A-Za-z_]\w*)\+?=/;

function unwrapPassThrough(name: string, argv: readonly string[]): string[] | undefined {
  let i = 1;
  switch (name) {
    case 'env': {
      let endOpts = false;
      for (; i < argv.length; i++) {
        const arg = argv[i]!;
        if (!endOpts && arg === '--') { endOpts = true; continue; }
        if (!endOpts && arg.startsWith('-')) return undefined;
        const match = ASSIGNMENT_RE.exec(arg);
        if (match) {
          if (retargets(match[1]!)) return undefined;
          continue;
        }
        break;
      }
      return i < argv.length ? argv.slice(i) : undefined;
    }
    case 'command':
    case 'exec':
      if (argv[i] === '--') i++;
      if (i < argv.length && argv[i]!.startsWith('-')) return undefined;
      return i < argv.length ? argv.slice(i) : undefined;
    case 'nohup':
    case 'setsid':
    case 'time':
      for (; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--') { i++; break; }
        if (name === 'setsid' && (arg === '-w' || arg === '--wait')) continue;
        if (name === 'time' && arg === '-p') continue;
        if (arg.startsWith('-')) return undefined;
        break;
      }
      return i < argv.length ? argv.slice(i) : undefined;
    case 'nice':
      for (; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--') { i++; break; }
        if (arg === '-n' || arg === '--adjustment') { i++; continue; }
        if (arg.startsWith('--adjustment=') || /^-\d+$/.test(arg) || /^-n\d+$/.test(arg)) continue;
        if (arg.startsWith('-')) return undefined;
        break;
      }
      return i < argv.length ? argv.slice(i) : undefined;
    case 'timeout':
      for (; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--') { i++; break; }
        if (arg === '-k' || arg === '--kill-after' || arg === '-s' || arg === '--signal') { i++; continue; }
        if (arg.startsWith('--kill-after=') || arg.startsWith('--signal=')
          || arg === '--preserve-status' || arg === '--foreground' || arg === '-v' || arg === '--verbose') continue;
        if (arg.startsWith('-')) return undefined;
        break;
      }
      i++; // Skip the required duration operand.
      return i < argv.length ? argv.slice(i) : undefined;
    case 'stdbuf':
      for (; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === '--') { i++; break; }
        if (arg === '-i' || arg === '-o' || arg === '-e'
          || arg === '--input' || arg === '--output' || arg === '--error') { i++; continue; }
        if (/^(--input=|--output=|--error=|-[ioe].+)/.test(arg)) continue;
        if (arg.startsWith('-')) return undefined;
        break;
      }
      return i < argv.length ? argv.slice(i) : undefined;
    default:
      return undefined;
  }
}

function collectInnerArgvs(argv: readonly string[], depth: number, out: string[][]): void {
  let current = argv;
  while (current.length > 0) {
    const name = basename(current[0]!);
    out.push([name, ...current.slice(1)]);
    if (SHELLS.has(name)) {
      const parsed = parseShellInvocation(current.slice(1), name);
      if (parsed.plain && parsed.scriptIndex >= 0 && parsed.scriptIndex === current.length - 2 && depth < MAX_DEPTH) {
        out.push(...commandArgvs(current[1 + parsed.scriptIndex]!, depth + 1));
      }
      break;
    }
    if (!PASS_THROUGH.has(name)) break;
    const next = unwrapPassThrough(name, current);
    if (!next) break;
    current = next;
  }
}

/**
 * Every argv a shell line starts, so that an approval of the line can be matched exactly when a shim
 * later asks about one of its programs. Program names are reduced to their basename.
 */
export function commandArgvs(line: string, depth = 0): string[][] {
  const simples = parse(line, depth);
  for (const { words } of simples) {
    let start = 0;
    let hasBareTargetAssign = false;
    while (start < words.length) {
      const match = ASSIGNMENT_RE.exec(words[start]!);
      if (match) {
        if (retargets(match[1]!)) hasBareTargetAssign = true;
        start++;
      } else if (KEYWORDS.has(words[start]!)) {
        start++;
      } else {
        break;
      }
    }
    if (start >= words.length) {
      if (hasBareTargetAssign) return [];
    } else if (changesContext(words.slice(start))) {
      return [];
    }
  }
  const out: string[][] = [];
  for (const { words } of simples) {
    let start = 0;
    let setsTargetEnv = false;
    while (start < words.length) {
      const match = ASSIGNMENT_RE.exec(words[start]!);
      if (match) {
        if (retargets(match[1]!)) setsTargetEnv = true;
        start++;
      } else if (KEYWORDS.has(words[start]!)) {
        start++;
      } else {
        break;
      }
    }
    if (start >= words.length || setsTargetEnv) continue;
    collectInnerArgvs(words.slice(start), depth, out);
  }
  return out;
}

export interface ApprovalGrant {
  command: string;
  remainingShellWrappers: number;
  remainingArgvs: string[];
}

/** Creates a single-use grant for the inner programs an approved hook line or wrapper shim starts. */
export function createApprovalGrant(
  approved: { command: string; argv?: readonly string[] },
): ApprovalGrant | null {
  if (!approved.argv?.length) {
    return {
      command: approved.command,
      remainingShellWrappers: 1,
      remainingArgvs: commandArgvs(approved.command).map((a) => JSON.stringify(a)),
    };
  }
  const first = basename(approved.argv[0]!);
  if (SHELLS.has(first)) {
    const parsed = parseShellInvocation(approved.argv.slice(1), first);
    if (!parsed.plain || parsed.scriptIndex < 0 || parsed.scriptIndex !== approved.argv.length - 2) return null;
    const remainingArgvs = commandArgvs(approved.command).map((a) => JSON.stringify(a));
    return remainingArgvs.length > 0 ? { command: approved.command, remainingShellWrappers: 0, remainingArgvs } : null;
  }
  if (PASS_THROUGH.has(first)) {
    const next = unwrapPassThrough(first, approved.argv);
    if (!next) return null;
    const argvs: string[][] = [];
    collectInnerArgvs(next, 0, argvs);
    const remainingArgvs = argvs.map((a) => JSON.stringify(a));
    return remainingArgvs.length > 0 ? { command: approved.command, remainingShellWrappers: 0, remainingArgvs } : null;
  }
  return null;
}

/** A shell given only ordinary flags and one `-c` script, so the script says all that it does. */
export function isPlainShellCall(argv: readonly string[]): boolean {
  const name = basename(argv[0] ?? '');
  if (!SHELLS.has(name)) return false;
  const parsed = parseShellInvocation(argv.slice(1), name);
  return parsed.plain && parsed.scriptIndex >= 0 && parsed.scriptIndex === argv.length - 2;
}

function isExpandedWrapper(argv: readonly string[]): boolean {
  const name = argv[0] ?? '';
  if (SHELLS.has(name)) return isPlainShellCall(argv);
  return PASS_THROUGH.has(name) && unwrapPassThrough(name, argv) !== undefined;
}

/** Whether everything left in the grant is started by this shell, so the grant can live as long as it. */
export function runsRestOfGrant(grant: ApprovalGrant, argv: readonly string[]): boolean {
  if (!isPlainShellCall(argv)) return false;
  const inner = commandArgvs(argv[argv.length - 1]!).map((a) => JSON.stringify(a));
  return grant.remainingArgvs.every((entry) => {
    const at = inner.indexOf(entry);
    if (at >= 0) inner.splice(at, 1);
    return at >= 0;
  });
}

/**
 * Whether a command that needs approval sits behind another one in the grant, so it may start long
 * after the decision. Plain `-c` shells and pass-through wrappers only start what follows, so they
 * do not count; a shell running a script (`bash build.sh`) does.
 */
export function waitsForEarlierCommand(grant: ApprovalGrant, needsApproval: (line: string) => boolean): boolean {
  return grant.remainingArgvs
    .map((entry) => JSON.parse(entry) as string[])
    .filter((argv) => !isExpandedWrapper(argv))
    .slice(1)
    .some((argv) => needsApproval(argv.map(quoteArg).join(' ')));
}

/** Consumes one matching argv or plain shell wrapper from a grant; returns true only when matched. */
export function consumeApproval(
  grant: ApprovalGrant,
  command: string,
  argv: readonly string[],
): boolean {
  const name = basename(argv[0] ?? '');
  const wanted = JSON.stringify([name, ...argv.slice(1)]);
  const idx = grant.remainingArgvs.indexOf(wanted);
  if (idx >= 0) {
    grant.remainingArgvs.splice(idx, 1);
    return true;
  }
  if (grant.remainingShellWrappers > 0 && command === grant.command && isPlainShellCall(argv)) {
    grant.remainingShellWrappers -= 1;
    return true;
  }
  return false;
}
