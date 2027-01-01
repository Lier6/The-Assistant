/** Turns subtitle files and speech recognizer output into plain text with timestamps. */

/** About eight hours of fast speech. */
const MAX_TRANSCRIPT_CHARS = 600_000;
/** Cues are joined into one line until this many seconds have passed. */
const LINE_SECONDS = 15;

export interface SpokenSegment {
  start: number;
  text: string;
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Reads WebVTT and SRT. Automatic captions repeat the previous line in every cue; repeats are dropped. */
export function parseSubtitles(raw: string): SpokenSegment[] {
  const segments: SpokenSegment[] = [];
  const recent: string[] = [];
  let start: number | null = null;
  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const time = /^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s+-->/.exec(line);
    if (time) {
      start = Number(time[1] ?? 0) * 3600 + Number(time[2]) * 60 + Number(time[3]);
      continue;
    }
    if (!line.trim()) {
      // YouTube puts a line with one space inside a cue; only an empty line ends it.
      if (line === '') start = null;
      continue;
    }
    if (start === null) continue;
    const text = decodeEntities(line.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    if (!text || recent.includes(text)) continue;
    recent.push(text);
    if (recent.length > 2) recent.shift();
    segments.push({ start, text });
  }
  return segments;
}

/** Reads `12.340 -- 15.120: TEXT` lines. Some models write capitals only; those are made readable. */
export function parseRecognizedSpeech(raw: string): SpokenSegment[] {
  return [...raw.matchAll(/^\s*(\d+(?:\.\d+)?)\s+--\s+\d+(?:\.\d+)?:[ \t]*(\S.*)$/gm)]
    .map((m) => {
      const text = m[2]!.trim();
      return { start: Number(m[1]), text: text === text.toUpperCase() ? text.toLowerCase() : text };
    });
}

export function formatTranscript(segments: readonly SpokenSegment[]): string {
  const lines: Array<{ start: number; text: string }> = [];
  for (const { start, text } of segments) {
    const last = lines.at(-1);
    if (last && start - last.start < LINE_SECONDS) last.text += ` ${text}`;
    else lines.push({ start, text });
  }
  const out = lines.map((line) => `[${formatClock(line.start)}] ${line.text}`).join('\n');
  return out.length > MAX_TRANSCRIPT_CHARS ? `${out.slice(0, MAX_TRANSCRIPT_CHARS)}\n...[truncated]` : out;
}
