/** Picks the commands that check a repository: `run:` steps of its GitHub workflows, then the usual manifest scripts. */
import fs from 'node:fs';
import path from 'node:path';
import { inspectPreExec } from '../policy/preexec-gate.ts';

export interface CheckCommand {
  name: string;
  run: string;
}

type Yaml = string | Yaml[] | { [key: string]: Yaml };

/** Installs, secrets and publishing belong to CI. An install here could also empty a `node_modules` linked to the main checkout. */
const CI_ONLY_RE = new RegExp([
  String.raw`\$\{\{`, String.raw`\bsudo\b`, String.raw`\bapt(-get)?\b`, String.raw`\bbrew\b`, String.raw`\bchoco\b`,
  String.raw`\bpip3? install\b`, String.raw`-m pip install`, String.raw`\buv (sync|pip)\b`, String.raw`\bpoetry install\b`,
  String.raw`\b(npm|pnpm|yarn|bun)\s+(ci|i|install|add)\b`, String.raw`^\s*yarn\s*$`, String.raw`\bcorepack\b`,
  String.raw`\bcurl\b`, String.raw`\bwget\b`, String.raw`\bdocker\b`, String.raw`\bgh\s`, String.raw`\bgit\s+(push|config|commit|tag|checkout|reset|clean)\b`,
  String.raw`\b(deploy|publish|release|upload)\b`, String.raw`\bGITHUB_\w+`,
].join('|'), 'im');
/** Steps and jobs limited to one branch or event say nothing about a task branch. */
const BRANCH_ONLY_RE = /refs\/heads\/|github\.ref\b|github\.ref_name|github\.event_name\s*==\s*'(push|schedule|release|workflow_dispatch)'/;
const MAX_COMMANDS = 20;

const unquote = (raw: string): string => {
  const text = raw.trim();
  const quoted = /^(["'])([\s\S]*)\1(?:\s+#.*)?$/.exec(text);
  if (quoted) return quoted[1] === "'" ? quoted[2]!.replace(/''/g, "'") : quoted[2]!.replace(/\\(["\\])/g, '$1');
  return text.replace(/\s+#.*$/, '');
};

/** The part of YAML workflows use: nested maps and lists, plain or quoted values, `|` and `>` blocks. Flow values stay text. */
export function parseWorkflowYaml(text: string): Yaml {
  const rows = text.replace(/\r/g, '').split('\n').map((line) => ({ indent: line.length - line.trimStart().length, text: line.trim(), line }));
  let at = 0;
  const skipBlank = () => {
    while (at < rows.length && (rows[at]!.text === '' || rows[at]!.text.startsWith('#') || rows[at]!.text === '---')) at += 1;
  };
  const block = (parent: number, folded: boolean): string => {
    const out: string[] = [];
    let base = -1;
    for (; at < rows.length; at += 1) {
      const row = rows[at]!;
      if (row.text === '') {
        out.push('');
        continue;
      }
      if (row.indent <= parent) break;
      if (base < 0) base = row.indent;
      out.push(row.line.slice(Math.min(base, row.indent)));
    }
    return (folded ? out.join(' ') : out.join('\n')).trim();
  };
  const value = (raw: string, indent: number): Yaml => {
    if (/^[|>][-+\d]*(\s+#.*)?$/.test(raw)) return block(indent, raw.startsWith('>'));
    if (raw !== '' && !raw.startsWith('#')) return unquote(raw);
    skipBlank();
    const next = rows[at];
    // A list may sit at the same indent as the key that holds it.
    if (!next || next.indent < indent || (next.indent === indent && !/^-(\s|$)/.test(next.text))) return '';
    return node(next.indent);
  };
  const node = (indent: number): Yaml => {
    skipBlank();
    if (/^-(\s|$)/.test(rows[at]!.text)) {
      const list: Yaml[] = [];
      for (skipBlank(); at < rows.length && rows[at]!.indent === indent && /^-(\s|$)/.test(rows[at]!.text); skipBlank()) {
        const row = rows[at]!;
        const rest = row.text.slice(1).trimStart();
        const inner = indent + (row.text.length - rest.length);
        if (/^[\w.-]+:(\s|$)/.test(rest)) {
          rows[at] = { indent: inner, text: rest, line: ' '.repeat(inner) + rest };
          list.push(node(inner));
        } else {
          at += 1;
          list.push(value(rest, indent));
        }
      }
      return list;
    }
    const map: { [key: string]: Yaml } = Object.create(null);
    for (skipBlank(); at < rows.length && rows[at]!.indent === indent; skipBlank()) {
      const pair = /^("[^"]+"|'[^']+'|[^\s:#][^:]*):(?:\s+(.*))?$/.exec(rows[at]!.text);
      if (!pair) throw new Error(`Unsupported YAML: ${rows[at]!.text.slice(0, 80)}`);
      at += 1;
      map[unquote(pair[1]!)] = value(pair[2] ?? '', indent);
    }
    return map;
  };
  skipBlank();
  return at < rows.length ? node(rows[at]!.indent) : '';
}

const asMap = (v: Yaml | undefined): { [key: string]: Yaml } => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const asText = (v: Yaml | undefined): string => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v));
const defaultDir = (v: Yaml | undefined) => asText(asMap(asMap(asMap(v).defaults).run)['working-directory']);

/** Whether a job runs on this kind of machine; an unknown label (matrix, self-hosted) counts as yes. */
function runsHere(label: string, platform: NodeJS.Platform): boolean {
  const wanted = [[/windows/i, 'win32'], [/macos/i, 'darwin'], [/ubuntu|linux/i, 'linux']] as const;
  const named = wanted.filter(([re]) => re.test(label)).map(([, os]) => os as string);
  return named.length === 0 || named.includes(platform);
}

/** Commands of one workflow that make sense in a local checkout, in order. */
export function commandsFromWorkflow(text: string, platform: NodeJS.Platform = process.platform): CheckCommand[] {
  let doc: { [key: string]: Yaml };
  try {
    doc = asMap(parseWorkflowYaml(text));
  } catch {
    return [];
  }
  if (!/\b(push|pull_request)\b/.test(asText(doc.on))) return [];
  const out: CheckCommand[] = [];
  for (const job of Object.values(asMap(doc.jobs)).map(asMap)) {
    // Services and containers do not exist here, so their tests could only fail.
    if (job.services || job.container || BRANCH_ONLY_RE.test(asText(job.if)) || !runsHere(asText(job['runs-on']), platform)) continue;
    for (const step of (Array.isArray(job.steps) ? job.steps : []).map(asMap)) {
      const run = asText(step.run).trim();
      if (!run || CI_ONLY_RE.test(run) || BRANCH_ONLY_RE.test(asText(step.if)) || asText(step.env).includes('${{')) continue;
      if (/^(pwsh|powershell|cmd)\b/.test(asText(step.shell)) && platform !== 'win32') continue;
      const dir = asText(step['working-directory']) || defaultDir(job) || defaultDir(doc);
      if (!/^[\w./-]*$/.test(dir) || dir.startsWith('/') || dir.split('/').includes('..')) continue;
      if (inspectPreExec({ command: run }).length > 0) continue;
      const command = dir && !/^\.\/?$/.test(dir) ? `cd "${dir}"\n${run}` : run;
      if (!out.some((c) => c.run === command)) out.push({ name: (asText(step.name) || run.split('\n')[0]!).slice(0, 80), run: command });
    }
  }
  return out;
}

function manifestCommands(root: string): CheckCommand[] {
  const has = (file: string) => fs.existsSync(path.join(root, file));
  const read = (file: string) => (has(file) ? fs.readFileSync(path.join(root, file), 'utf8') : '');
  const out: CheckCommand[] = [];
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(read('package.json') || '{}') as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    // A broken package.json fails the task's own tests; nothing to run from it.
  }
  const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
  for (const name of ['lint', 'typecheck', 'test', 'build']) {
    if (typeof scripts[name] !== 'string' || /no test specified/.test(scripts[name])) continue;
    out.push({ name: `${manager} run ${name}`, run: `${manager} run ${name}` });
  }
  if (['pyproject.toml', 'pytest.ini', 'setup.cfg'].some(has) && (has('tests') || has('test'))) {
    out.push({ name: 'pytest', run: 'python3 -m pytest -q' });
  }
  if (/^test:/m.test(read('Makefile'))) out.push({ name: 'make test', run: 'make test' });
  return out;
}

/** What to run before publishing: CI's own commands first, then manifest scripts CI does not already call. */
export function suggestChecks(root: string): CheckCommand[] {
  const dir = path.join(root, '.github', 'workflows');
  const out: CheckCommand[] = [];
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort() : []) {
    for (const command of commandsFromWorkflow(fs.readFileSync(path.join(dir, file), 'utf8'))) {
      if (!out.some((c) => c.run === command.run)) out.push(command);
    }
  }
  const fromCi = out.map((c) => c.run).join('\n');
  for (const command of manifestCommands(root)) {
    const script = command.run.split(' ').at(-1)!;
    const covered = command.run.includes(' run ')
      ? new RegExp(`\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?${script}(?![\\w:-])`).test(fromCi)
      : command.name === 'pytest' ? /\bpytest\b/.test(fromCi) : /\bmake test\b/.test(fromCi);
    if (!covered) out.push(command);
  }
  return out.slice(0, MAX_COMMANDS);
}
