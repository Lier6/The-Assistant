import {
  AdapterError,
  normalizeHandoffObject,
  parseHandoffJson,
  type WorkerHandoff,
} from './types.ts';

function unwrapSingleJsonFence(text: string): string {
  const trimmed = text.trim();
  const m = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return m ? m[1]!.trim() : trimmed;
}

function tryExtractLastFencedJson(text: string, adapterName: string): WorkerHandoff | null {
  const re = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  const matches: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]?.trim()) {
      matches.push(m[1].trim());
    }
  }
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(matches[i]!) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.summary === 'string' && typeof rec.status === 'string') {
          return normalizeHandoffObject(rec, adapterName);
        }
      }
    } catch {
      // Ignore non-handoff fenced blocks.
    }
  }
  return null;
}

function tryExtractLastBalancedHandoffJson(text: string, adapterName: string): WorkerHandoff | null {
  for (let end = text.lastIndexOf('}'); end !== -1; end = text.lastIndexOf('}', end - 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = end; i >= 0; i -= 1) {
      const ch = text[i]!;
      if (inString) {
        if (ch === '"' && !isPrecededByOddBackslashes(text, i)) {
          inString = false;
        }
        continue;
      }
      if (ch === '"' && !escaped) {
        inString = true;
        continue;
      }
      escaped = false;
      if (ch === '}') {
        depth += 1;
      } else if (ch === '{') {
        depth -= 1;
        if (depth === 0) {
          const slice = text.slice(i, end + 1);
          if (slice.includes('"summary"') && slice.includes('"status"')) {
            try {
              const parsed = JSON.parse(slice) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const rec = parsed as Record<string, unknown>;
                if (typeof rec.summary === 'string' && typeof rec.status === 'string') {
                  return normalizeHandoffObject(rec, adapterName);
                }
              }
            } catch {
              // Keep scanning earlier JSON candidates.
            }
          }
          break;
        }
      }
    }
  }
  return null;
}

function isPrecededByOddBackslashes(text: string, idx: number): boolean {
  let count = 0;
  for (let i = idx - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

const HANDOFF_TOP_KEYS = new Set([
  'schemaVersion',
  'source',
  'status',
  'summary',
  'reply',
  'touchedFiles',
  'commands',
  'actions',
  'lessons',
  'lessonProposals',
  'habitProposals',
  'memoryProposals',
  'memoryUpdates',
  'personalNotes',
  'usedNotes',
  'targetBranch',
  'verifyStatus',
  'verifySummary',
  'verdict',
  'done',
  'nextStep',
]);

type ContainerFrame =
  | { kind: 'object'; expect: 'key' | 'colon' | 'value' | 'comma' }
  | { kind: 'array'; expect: 'value' | 'comma' };

function skipWs(text: string, idx: number): number {
  let i = idx;
  while (i < text.length && /\s/.test(text[i]!)) {
    i += 1;
  }
  return i;
}

function isValidEscapeAt(text: string, idx: number): boolean {
  const next = text[idx + 1];
  if (!next) return false;
  if ('"\\/bfnrt'.includes(next)) return true;
  if (next === 'u') {
    return /^[0-9a-fA-F]{4}$/.test(text.slice(idx + 2, idx + 6));
  }
  return false;
}

function isClosingQuote(
  text: string,
  quoteIdx: number,
  role: 'key' | 'top-value' | 'nested-value' | 'array-value',
  seenTopKeys: Set<string>,
): boolean {
  const after = skipWs(text, quoteIdx + 1);
  const nextCh = text[after];
  if (role === 'key') {
    return nextCh === ':';
  }
  if (role === 'top-value') {
    if (nextCh === '}') {
      return skipWs(text, after + 1) === text.length;
    }
    if (nextCh === ',') {
      const m = text.slice(after + 1).match(/^\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*:/);
      if (!m) return false;
      const nextKey = m[1]!;
      if (!HANDOFF_TOP_KEYS.has(nextKey) || seenTopKeys.has(nextKey)) return false;
      const matchEnd = after + 1 + m[0].length;
      const laterRe = new RegExp(`,\\s*"${nextKey}"\\s*:`);
      return !laterRe.test(text.slice(matchEnd));
    }
    return false;
  }
  if (role === 'nested-value') {
    if (nextCh === '}') return true;
    if (nextCh === ',') {
      return /^\s*"[A-Za-z_][A-Za-z0-9_]*"\s*:/.test(text.slice(after + 1));
    }
    return false;
  }
  // array-value
  if (nextCh === ']') return true;
  if (nextCh === ',') {
    return /^\s*(?:["{\[\-\d]|true|false|null)/.test(text.slice(after + 1));
  }
  return false;
}

function repairHandoffJsonStrings(candidate: string): string | null {
  const stack: ContainerFrame[] = [];
  const seenTopKeys = new Set<string>();
  let inString = false;
  let stringRole: 'key' | 'top-value' | 'nested-value' | 'array-value' = 'key';
  let currentKey = '';
  let out = '';

  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i]!;
    if (inString) {
      if (ch === '\\') {
        if (isValidEscapeAt(candidate, i)) {
          const esc = candidate[i + 1]!;
          if (esc === 'u') {
            const seq = candidate.slice(i, i + 6);
            out += seq;
            if (stringRole === 'key' && stack.length === 1) currentKey += seq;
            i += 5;
          } else {
            out += '\\' + esc;
            if (stringRole === 'key' && stack.length === 1) currentKey += '\\' + esc;
            i += 1;
          }
        } else {
          out += '\\\\';
          if (stringRole === 'key' && stack.length === 1) currentKey += '\\';
        }
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === '\n') out += '\\n';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\t') out += '\\t';
        else out += `\\u${code.toString(16).padStart(4, '0')}`;
        continue;
      }

      if (ch === '"') {
        if (isClosingQuote(candidate, i, stringRole, seenTopKeys)) {
          out += '"';
          inString = false;
          const top = stack[stack.length - 1];
          if (top?.kind === 'object') {
            if (stringRole === 'key') {
              if (stack.length === 1) seenTopKeys.add(currentKey);
              top.expect = 'colon';
            } else {
              top.expect = 'comma';
            }
          } else if (top?.kind === 'array') {
            top.expect = 'comma';
          }
        } else {
          out += '\\"';
          if (stringRole === 'key' && stack.length === 1) currentKey += '"';
        }
        continue;
      }

      out += ch;
      if (stringRole === 'key' && stack.length === 1) currentKey += ch;
      continue;
    }

    // Outside string
    if (ch === '"') {
      const top = stack[stack.length - 1];
      if (!top) return null;
      if (top.kind === 'object') {
        if (top.expect === 'key') {
          stringRole = 'key';
          currentKey = '';
        } else if (top.expect === 'value') {
          stringRole = stack.length === 1 ? 'top-value' : 'nested-value';
        } else {
          return null;
        }
      } else {
        if (top.expect !== 'value') return null;
        stringRole = 'array-value';
      }
      inString = true;
      out += '"';
      continue;
    }

    if (ch === '{') {
      stack.push({ kind: 'object', expect: 'key' });
      out += ch;
      continue;
    }
    if (ch === '[') {
      stack.push({ kind: 'array', expect: 'value' });
      out += ch;
      continue;
    }
    if (ch === '}' || ch === ']') {
      const expectedKind = ch === '}' ? 'object' : 'array';
      if (stack.length === 0 || stack[stack.length - 1]!.kind !== expectedKind) return null;
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent && parent.expect === 'value') {
        parent.expect = 'comma';
      }
      out += ch;
      continue;
    }
    if (ch === ':') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'object') return null;
      top.expect = 'value';
      out += ch;
      continue;
    }
    if (ch === ',') {
      const top = stack[stack.length - 1];
      if (!top) return null;
      top.expect = top.kind === 'object' ? 'key' : 'value';
      out += ch;
      continue;
    }
    if (!/\s/.test(ch)) {
      const top = stack[stack.length - 1];
      if (top && top.expect === 'value') {
        const rest = candidate.slice(i);
        const lit = rest.match(/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
        if (lit) {
          out += lit[0];
          i += lit[0].length - 1;
          top.expect = 'comma';
          continue;
        }
      }
    }
    out += ch;
  }

  return inString || stack.length !== 0 ? null : out;
}

function tryRepairMalformedHandoffJson(text: string, adapterName: string): WorkerHandoff | null {
  const unwrapped = unwrapSingleJsonFence(text);
  const end = unwrapped.lastIndexOf('}');
  if (end === -1) return null;

  const startRe = /\{\s*"(?:summary|reply|status|schemaVersion|source)"\s*:/g;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(unwrapped)) !== null) {
    if (m.index < end) {
      starts.push(m.index);
    }
  }

  const ordered: number[] = [];
  for (const idx of starts) {
    if (idx === 0) ordered.push(idx);
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const idx = starts[i]!;
    if (idx > 0 && unwrapped[idx - 1] === '\n') ordered.push(idx);
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const idx = starts[i]!;
    if (idx > 0 && unwrapped[idx - 1] !== '\n') ordered.push(idx);
  }

  for (const start of ordered) {
    const slice = unwrapped.slice(start, end + 1);
    if (!slice.includes('"summary"') || !slice.includes('"status"')) continue;
    const repaired = repairHandoffJsonStrings(slice);
    if (!repaired) continue;
    try {
      const parsed = JSON.parse(repaired) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.summary === 'string' && typeof rec.status === 'string') {
          return normalizeHandoffObject(rec, adapterName);
        }
      }
    } catch {
      // Keep scanning earlier candidates.
    }
  }
  return null;
}

export function extractWorkerHandoff(
  rawText: string,
  adapterName: string,
  options: { allowPlainTextChatFallback?: boolean } = {},
): WorkerHandoff {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new AdapterError('INVALID_JSON', `Empty handoff output from ${adapterName}.`);
  }

  const unwrapped = unwrapSingleJsonFence(trimmed);
  try {
    return parseHandoffJson(unwrapped, adapterName);
  } catch {
    // Try extracting embedded handoff JSON before falling back to chat text or failing closed.
  }

  const fenced = tryExtractLastFencedJson(trimmed, adapterName);
  if (fenced) {
    return fenced;
  }

  const repaired = tryRepairMalformedHandoffJson(trimmed, adapterName);
  if (repaired) {
    return repaired;
  }

  const balanced = tryExtractLastBalancedHandoffJson(trimmed, adapterName);
  if (balanced) {
    return balanced;
  }

  if (options.allowPlainTextChatFallback) {
    const firstLine = trimmed.split(/\r?\n/)[0]?.trim() || 'Completed response';
    return normalizeHandoffObject(
      {
        schemaVersion: 1,
        source: adapterName,
        status: 'ok',
        summary: firstLine.slice(0, 160),
        reply: trimmed,
        touchedFiles: [],
        commands: [],
        actions: [],
        verifyStatus: 'SKIPPED',
        done: true,
      },
      adapterName,
    );
  }

  throw new AdapterError(
    'INVALID_JSON',
    `Invalid handoff JSON from ${adapterName}: expected a WorkerHandoff JSON object.`,
  );
}
