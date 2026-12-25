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
