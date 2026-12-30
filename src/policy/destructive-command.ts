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

/** Splits a shell command line into simple commands. Substitutions are returned as commands too. */
function parse(source: string, depth: number): Simple[] {
  const out: Simple[] = [];
  let current: Simple = { words: [], stdin: [] };
  let word: string | null = null;
  /** What the next word is: a redirect target (dropped), a here-string, or a heredoc delimiter. */
  let expect: '' | 'redirect' | 'herestring' | 'heredoc' = '';
  const heredocs: Array<{ delimiter: string; owner: Simple }> = [];
  let piped: string[] | undefined;
  let i = 0;

  const endWord = (): void => {
    if (word === null) return;
    if (expect === 'herestring') current.stdin.push(word);
    else if (expect === 'heredoc') heredocs.push({ delimiter: word, owner: current });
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
  /** Reads `$( … )` or a backtick pair starting at `i`; returns false when neither starts there. */
  const substitution = (): boolean => {
    if (source[i] === '`') {
      const end = source.indexOf('`', i + 1);
      const stop = end < 0 ? source.length : end;
      nested(source.slice(i + 1, stop));
      i = stop;
      return true;
    }
    if (source[i] !== '$' || source[i + 1] !== '(') return false;
    let level = 0;
    let j = i + 1;
    for (; j < source.length; j++) {
      if (source[j] === '(') level++;
      else if (source[j] === ')' && --level === 0) break;
    }
    nested(source.slice(i + 2, j));
    i = j;
    return true;
  };

  for (; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "'") {
      const end = source.indexOf("'", i + 1);
      const stop = end < 0 ? source.length : end;
      word = (word ?? '') + source.slice(i + 1, stop);
      i = stop;
    } else if (ch === '"') {
      word ??= '';
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === '\\' && /["\\$`\n]/.test(source[i + 1] ?? '')) word += source[++i];
        else if (!substitution()) word += source[i];
      }
    } else if (ch === '\\') {
      const next = source[++i] ?? '';
      if (next !== '\n') word = (word ?? '') + next;
    } else if (substitution()) {
      word ??= '';
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '#' && word === null) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
    } else if (ch === '\n') {
      endCommand();
      // Heredoc bodies start on the line after the one that declared them.
      for (const { delimiter, owner } of heredocs.splice(0)) {
        const lines: string[] = [];
        while (i + 1 < source.length) {
          const end = source.indexOf('\n', i + 1);
          const stop = end < 0 ? source.length : end;
          const line = source.slice(i + 1, stop);
          i = stop;
          if (line.trim() === delimiter) break;
          lines.push(line);
        }
        owner.stdin.push(lines.join('\n'));
      }
    } else if (ch === '<' || ch === '>') {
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
    } else if (/[;&(){}]/.test(ch)) {
      // `{}` on its own is an argument (find, xargs), not a group.
      if (ch === '{' && source[i + 1] === '}') {
        word = (word ?? '') + '{}';
        i++;
      } else {
        endCommand();
      }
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
  'command', 'exec', 'builtin', 'flock', 'watch', 'parallel', 'npx', 'bunx', 'find', 'su', 'ssh',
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
  '--server', '--token', '--as', '--as-group', '--request-timeout', '-v',
]);
const DOCKER_FLAGS = new Set(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level']);
const COMPOSE_FLAGS = new Set([
  '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile',
  '--ansi', '--progress', '--parallel',
]);
const PACKAGE_FLAGS = new Set([
  '--registry', '--tag', '--access', '--otp', '--userconfig', '--prefix', '--cache', '--loglevel',
  '-w', '--workspace', '-C', '--dir', '--filter', '-F', '--cwd',
]);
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

function destructiveProgram(name: string, args: string[]): boolean {
  switch (name) {
    case 'terraform':
    case 'tofu':
    case 'terragrunt': {
      const words = positionals(args, new Set());
      const verb = words[0] === 'run-all' ? words[1] : words[0];
      return verb === 'destroy' || verb === 'apply';
    }
    case 'kubectl':
    case 'oc': {
      const verb = positionals(args, KUBE_FLAGS)[0];
      return verb === 'delete' || verb === 'drain';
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
      const words = positionals(args, PACKAGE_FLAGS);
      if (words[0] === 'npm') words.shift(); // yarn npm publish
      if (words[0] === 'workspace') words.splice(0, 2); // yarn workspace <name> publish
      if (words[0] === 'workspaces' && words[1] === 'foreach') return words.includes('publish');
      return words[0] === 'publish' || words[0] === 'unpublish';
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
    const flag = args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
    if (flag >= 0) return recurse(args[flag + 1] ?? '');
    return stdin.some(recurse);
  }
  if (name === 'eval') return recurse(args.join(' '));

  // A program run by a wrapper, or inside a container or pod.
  const runsInside = ['docker', 'podman', 'kubectl', 'oc', 'docker-compose', 'pnpm', 'yarn'].includes(name)
    ? args.findIndex((a) => a === 'exec' || a === 'run' || a === 'dlx')
    : -1;
  if (WRAPPERS.has(name) || runsInside >= 0) {
    const rest = args.slice(runsInside + 1);
    // `su -c "…"` and `ssh host "…"` carry a whole command line in one argument.
    if ((name === 'su' || name === 'ssh' || name === 'watch') && rest.some((a) => /\s/.test(a) && recurse(a))) return true;
    const next = rest.findIndex((a) => TARGETS.has(basename(a)));
    if (next >= 0 && destructiveSimple({ words: rest.slice(next), stdin }, depth + 1)) return true;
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
