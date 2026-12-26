/**
 * Recognises commands that only READ, so that a word such as `systemctl` or `sudo` in them does not
 * raise a HITL card. Fail-closed: anything this parser does not fully understand returns false.
 */

interface Word {
  value: string;
  glob: boolean;
}

/** Splits on `;`, `|`, `&&`, `||`. Returns null for substitution, redirects, subshells, newlines, etc. */
function parseSegments(command: string): Word[][] | null {
  // `2>/dev/null` and `2>&1` are the only redirects accepted.
  const src = command.trim().replace(/(^|\s)2>(\/dev\/null|&1)(?=$|[\s;|&])/g, '$1');
  if (/[\r\n]/.test(src)) return null;

  const segments: Word[][] = [[]];
  let word: Word | null = null;
  let quote = '';

  const endWord = (): void => {
    if (word) segments[segments.length - 1]!.push(word);
    word = null;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      if (ch === quote) {
        quote = '';
        continue;
      }
      if (quote === '"') {
        if (ch === '`' || (ch === '$' && /[({[]/.test(src[i + 1] ?? ''))) return null;
        if (ch === '\\' && i + 1 < src.length) {
          word!.value += ch + src[++i]!;
          continue;
        }
      }
      word!.value += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= { value: '', glob: false };
    } else if (/[`$\\<>(){}]/.test(ch)) {
      return null;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === ';' || ch === '|' || ch === '&') {
      if (ch === '&' && src[i + 1] !== '&') return null;
      endWord();
      if (src[i + 1] === ch && ch !== ';') i++;
      segments.push([]);
    } else {
      word ??= { value: '', glob: false };
      word.value += ch;
      if (/[*?[]/.test(ch)) word.glob = true;
    }
  }
  if (quote) return null;
  endWord();

  const nonEmpty = segments.filter((s) => s.length > 0);
  return nonEmpty.length > 0 ? nonEmpty : null;
}

const READ_TOOL_RE = /^(?:(?:\/usr)?\/bin\/)?(cd|ls|grep|head|tail|wc|cat|sed)$/;

function isReadTool(segment: Word[]): boolean {
  const tool = READ_TOOL_RE.exec(segment[0]!.value)?.[1];
  if (!tool) return false;
  if (tool !== 'sed') return true;
  // sed scripts can write files and run programs: only `sed -n <line>[,<line>]p [files]`.
  const [, flag, script, ...files] = segment;
  return (
    flag?.value === '-n' &&
    /^\d+(,\d+)?p$/.test(script?.value ?? '') &&
    files.every((f) => !f.glob && !f.value.startsWith('-'))
  );
}

/** `show` without a property filter can print Environment= secrets, so properties are allowlisted. */
const SAFE_UNIT_PROPERTIES = new Set([
  'ActiveState',
  'SubState',
  'ActiveEnterTimestamp',
  'NRestarts',
]);

function isServiceStatusQuery(segment: Word[]): boolean {
  if (segment.some((w) => w.glob)) return false;
  const [tool, ...rest] = segment.map((w) => w.value);
  if (tool !== 'systemctl') return false;
  const args = rest.filter((a) => a !== '--no-pager');
  const verb = args.shift();
  const isUnit = (a: string): boolean => /^[A-Za-z0-9][\w@.-]*$/.test(a);

  if (verb === 'is-active' || verb === 'is-enabled') {
    return args.length > 0 && args.every(isUnit);
  }
  if (verb !== 'show') return false;

  let units = 0;
  const properties: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--value') continue;
    if (arg === '-p' || arg === '--property') properties.push(...(args[++i] ?? '').split(','));
    else if (arg.startsWith('--property=')) properties.push(...arg.slice(11).split(','));
    else if (isUnit(arg)) units++;
    else return false;
  }
  return units > 0 && properties.length > 0 && properties.every((p) => SAFE_UNIT_PROPERTIES.has(p));
}

export function isReadOnlyCommand(command: string): boolean {
  const segments = parseSegments(command);
  if (!segments) return false;
  // A service status query is accepted only on its own, never chained.
  if (segments.length === 1 && isServiceStatusQuery(segments[0]!)) return true;
  return segments.every(isReadTool);
}
