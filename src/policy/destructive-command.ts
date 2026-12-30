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
}

const MAX_DEPTH = 6;

const SHELL_OPTION = '[abefhiklmnoprstuvxBCEHOPT]';
/** `-c`, also bundled with other shell options: `-lc`, `-ce`. */
export const SHELL_COMMAND_FLAG = new RegExp(`^-${SHELL_OPTION}*c${SHELL_OPTION}*$`);

/** Where the `-c` script sits in a shell's arguments: -1 without `-c`, `args.length` when missing. */
export function shellScriptIndex(args: readonly string[]): number {
  const flag = args.findIndex((a) => SHELL_COMMAND_FLAG.test(a));
  if (flag < 0) return -1;
  /** `-o`, `+o`, `-O` and `+O`, alone or in a cluster, each take the next argument as their value. */
  let values = 0;
  for (let i = flag; i < args.length; i++) {
    const arg = args[i]!;
    if (i > flag && values > 0) values--;
    else if (arg === '--') return i + 1;
    else if (/^[-+]/.test(arg)) values += arg.startsWith('--') ? 0 : arg.replace(/[^oO]/g, '').length;
    else return i;
  }
  return args.length;
}

/** The script a shell runs for `-c`, or undefined when there is no such flag. */
export function shellScript(args: readonly string[]): string | undefined {
  const at = shellScriptIndex(args);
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

/** Splits a shell command line into simple commands. Substitutions are returned as commands too. */
function parse(source: string, depth: number): Simple[] {
  const out: Simple[] = [];
  let current: Simple = { words: [], stdin: [] };
  let word: string | null = null;
  /** What the next word is: a redirect target (dropped), a here-string, or a heredoc delimiter. */
  let expect: '' | 'redirect' | 'herestring' | 'heredoc' = '';
  const heredocs: Array<{ delimiter: string; owner: Simple; literal: boolean }> = [];
  /** Whether the current word was quoted: a quoted heredoc delimiter makes its body plain text. */
  let quoted = false;
  let piped: string[] | undefined;
  let i = 0;
  /** Inside `(( … ))`, `<<` and `>` are operators, not redirects that would swallow later lines. */
  let arithmetic = -1;

  const endWord = (): void => {
    const literal = quoted;
    quoted = false;
    if (word === null) return;
    if (expect === 'herestring') current.stdin.push(word);
    else if (expect === 'heredoc') heredocs.push({ delimiter: word, owner: current, literal });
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
      else if (name === 'cat') piped = done.stdin;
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
      // Heredoc bodies start on the line after the one that declared them.
      for (const { delimiter, owner, literal } of heredocs.splice(0)) {
        const lines: string[] = [];
        while (i + 1 < source.length) {
          const end = source.indexOf('\n', i + 1);
          const stop = end < 0 ? source.length : end;
          const line = source.slice(i + 1, stop);
          i = stop;
          if (line.trim() === delimiter) break;
          lines.push(line);
        }
        const body = lines.join('\n');
        if (!literal) expansions(body);
        owner.stdin.push(body);
      }
    } else if ((ch === '<' || ch === '>') && i > arithmetic) {
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      if (source.startsWith('<<<', i)) {
        expect = 'herestring';
        i += 2;
      } else if (source.startsWith('<<', i)) {
        expect = 'heredoc';
        i += source[i + 2] === '-' ? 2 : 1;
      } else {
        expect = 'redirect';
        if (source[i + 1] === '>' || source[i + 1] === '&') i++;
      }
    } else if (ch === '|') {
      const or = source[i + 1] === '|';
      if (or) i++;
      endCommand(!or);
    } else if (/[;&()]/.test(ch) || groupBrace()) {
      endCommand();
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

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SQL_CLIENTS = new Set([
  'psql', 'sqlite3', 'sqlite', 'mysql', 'mariadb', 'duckdb', 'clickhouse', 'clickhouse-client',
  'cockroach', 'sqlcmd', 'wrangler',
]);
/** Programs that run another program named later in their own arguments. */
const WRAPPERS = new Set([
  'env', 'xargs', 'sudo', 'doas', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'stdbuf', 'setsid',
  'command', 'exec', 'builtin', 'flock', 'watch', 'parallel', 'npx', 'bunx', 'su', 'ssh',
]);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
const TARGETS = new Set([
  ...SHELLS, ...SQL_CLIENTS, 'eval', 'terraform', 'tofu', 'terragrunt', 'kubectl', 'oc', 'helm',
  'docker', 'podman', 'docker-compose', 'podman-compose', 'npm', 'pnpm', 'yarn', 'bun', 'gh',
  'dropdb', 'dropuser', 'mysqladmin',
]);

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
const DOCKER_FLAGS = new Set(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level']);
const COMPOSE_FLAGS = new Set([
  '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile',
  '--ansi', '--progress', '--parallel',
]);
const PACKAGE_FLAGS = new Set([
  '--registry', '--tag', '--access', '--otp', '--userconfig', '--prefix', '--cache', '--loglevel',
  '--workspace', '-C', '--dir', '--filter', '-F', '--cwd',
]);
/** `-w <name>` picks a workspace in npm; in pnpm it is the value-less `--workspace-root`. */
const NPM_FLAGS = new Set([...PACKAGE_FLAGS, '-w']);
const GH_FLAGS = new Set(['-R', '--repo', '--hostname']);

/** True when SQL text drops or truncates something, or deletes rows without a WHERE clause. */
function destructiveSql(sql: string): boolean {
  // String literals and comments are removed first: their words are data, not statements.
  const code = sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  return code.split(';').some(
    (statement) =>
      /\balter\s+table\b[\s\S]*\bdrop\s+(?!not\b|default\b|identity\b|expression\b)/i.test(statement) ||
      /\b(drop\s+(table|database|schema|view|materialized\s+view|index|sequence|type|role|user|trigger|function|extension|column)|truncate(\s+table)?\s+["`\w[])/i.test(statement)
      || (/\bdelete\s+from\b/i.test(statement) && !/\bwhere\b/i.test(statement)),
  );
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
      const words = positionals(args, new Set());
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

function destructiveSimple({ words, stdin: own, piped = [] }: Simple, depth: number): boolean {
  const stdin = [...own, ...piped];
  let start = 0;
  while (start < words.length && (/^[A-Za-z_]\w*\+?=/.test(words[start]!) || KEYWORDS.has(words[start]!))) start++;
  if (start >= words.length) return false;
  const name = basename(words[start]!);
  const args = words.slice(start + 1);
  const recurse = (text: string): boolean => depth < MAX_DEPTH && inspect(text, depth + 1);

  if (SHELLS.has(name)) {
    const script = shellScript(args);
    return script === undefined ? stdin.some(recurse) : recurse(script);
  }
  if (name === 'eval') return recurse(args.join(' '));
  if (name === 'command' && /^-[a-zA-Z]*[vV]/.test(args[0] ?? '')) return false; // a lookup
  const runInner = (rest: string[]): boolean => {
    const next = rest.findIndex((a) => TARGETS.has(basename(a)));
    return next >= 0 && destructiveSimple({ words: rest.slice(next), stdin }, depth + 1);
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

  // A program run by a wrapper, or inside a container or pod.
  const runsInside = ['docker', 'podman', 'kubectl', 'oc', 'docker-compose', 'pnpm', 'yarn'].includes(name)
    ? args.findIndex((a) => a === 'exec' || a === 'run' || a === 'dlx')
    : -1;
  if (WRAPPERS.has(name) || runsInside >= 0) {
    const rest = args.slice(runsInside + 1);
    // `su -c "…"` and `ssh host "…"` carry a whole command line in one argument.
    if ((name === 'su' || name === 'ssh' || name === 'watch') && rest.some((a) => /\s/.test(a) && recurse(a))) return true;
    if (runInner(rest)) return true;
    if (WRAPPERS.has(name)) return false;
  }

  if (SQL_CLIENTS.has(name)) {
    // Each argument is read on its own; `--command=…` and `-e…` carry the SQL after the flag.
    return [...args.map((a) => a.replace(/^(--(command|execute|query)=|-[ceqQ](?=\S*\s))/, '')), ...stdin]
      .some(destructiveSql);
  }
  return destructiveProgram(name, args);
}

function inspect(command: string, depth: number): boolean {
  return parse(command, depth).some((simple) => destructiveSimple(simple, depth));
}

export function isDestructiveCommand(command: string): boolean {
  return inspect(command, 0);
}

/** Programs that pass their arguments on unchanged, so approving the line covers the inner program. */
const PASS_THROUGH = new Set(['env', 'sudo', 'nohup', 'nice', 'time', 'timeout', 'stdbuf', 'setsid', 'command', 'exec']);

/**
 * Every argv a shell line starts, so that an approval of the line can be matched exactly when a shim
 * later asks about one of its programs. Program names are reduced to their basename.
 */
export function commandArgvs(line: string, depth = 0): string[][] {
  const out: string[][] = [];
  for (const { words } of parse(line, depth)) {
    let start = 0;
    while (start < words.length && (/^[A-Za-z_]\w*\+?=/.test(words[start]!) || KEYWORDS.has(words[start]!))) start++;
    let argv = words.slice(start);
    while (argv.length > 0) {
      const name = basename(argv[0]!);
      out.push([name, ...argv.slice(1)]);
      const script = SHELLS.has(name) ? shellScript(argv.slice(1)) : undefined;
      if (script !== undefined && depth < MAX_DEPTH) out.push(...commandArgvs(script, depth + 1));
      if (!PASS_THROUGH.has(name)) break;
      const next = argv.findIndex((a, at) => at > 0 && TARGETS.has(basename(a)));
      if (next < 0) break;
      argv = argv.slice(next);
    }
  }
  return out;
}

/**
 * Whether an approved shell line also covers this exact argv, asked about by a shim. A shell must
 * run exactly the approved line with nothing after it, as extra parameters change what it does.
 */
export function approvalCovers(
  approved: { command: string; argv?: readonly string[] },
  command: string,
  argv: readonly string[],
): boolean {
  const name = basename(argv[0] ?? '');
  const wanted = JSON.stringify([name, ...argv.slice(1)]);
  if (approved.argv?.length) {
    const first = basename(approved.argv[0]!);
    if (JSON.stringify([first, ...approved.argv.slice(1)]) === wanted) return true;
    // A program approved on its own covers nothing else; a shell or wrapper covers what it starts.
    if (!SHELLS.has(first) && !PASS_THROUGH.has(first)) return false;
  }
  if (SHELLS.has(name) && command === approved.command
    && shellScriptIndex(argv.slice(1)) === argv.length - 2) return true;
  return commandArgvs(approved.command).some((a) => JSON.stringify(a) === wanted);
}
