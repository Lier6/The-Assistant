/**
 * Local speech recognition in many languages. Sound is handled in ten-minute pieces: memory stays
 * small, other videos get a turn in between, and a restart continues after the last finished piece.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseRecognizedSpeech, type SpokenSegment } from './captions.ts';

const PIECE_SECONDS = 600;
/** A piece whose samples disagree on the language is read again in parts of this length. */
const PART_SECONDS = 120;
const SAMPLE_SECONDS = 20;
/** Less speech than this in a piece is noise. */
const MIN_SPEECH_SECONDS = 1;
const WAV_BYTES_PER_SECOND = 32_000;
const THREADS = '--num-threads=2';
/**
 * Removes rumble and evens out the volume: without it, whole sentences that are quiet or spoken in
 * a noisy place are taken for silence.
 */
const CLEAN_SOUND = 'highpass=f=120,dynaudnorm=f=250:g=11:m=20';

/** Languages of Parakeet v3, as Whisper codes. */
const PARAKEET = new Set('bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro ru sk sl es sv uk'.split(' '));
const SENSE = new Set('zh yue ja ko'.split(' '));

export interface SpeechTools {
  vad: string;
  recognizer: string;
  detector: string;
  libDir: string;
  modelsDir: string;
}

export type ToolRun = (
  bin: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

interface Piece {
  languages: string[];
  segments: SpokenSegment[];
}

export function findSpeechTools(dir: string): SpeechTools | null {
  const tools: SpeechTools = {
    vad: path.join(dir, 'bin', 'sherpa-onnx-vad'),
    recognizer: path.join(dir, 'bin', 'sherpa-onnx-vad-with-offline-asr'),
    detector: path.join(dir, 'bin', 'sherpa-onnx-offline-language-identification'),
    libDir: path.join(dir, 'lib'),
    modelsDir: path.join(dir, 'models'),
  };
  const needed = [tools.vad, tools.recognizer, tools.detector, path.join(tools.modelsDir, 'silero_vad.onnx'), path.join(tools.modelsDir, 'language')];
  return needed.every((file) => fs.existsSync(file)) ? tools : null;
}

/** The model for a language: the one that measured best on a desktop CPU, else the widest one. */
export function speechModelFor(language: string): 'vi' | 'parakeet' | 'sense' | 'qwen' {
  if (language === 'vi') return 'vi';
  if (PARAKEET.has(language)) return 'parakeet';
  return SENSE.has(language) ? 'sense' : 'qwen';
}

/** Recognizer arguments for the model in `dir`, or null when it is not installed. */
function modelArgs(dir: string, model: string): string[] | null {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const arg = (flag: string, pattern: RegExp) => {
    const name = files.find((file) => pattern.test(file));
    return name ? `--${flag}=${path.join(dir, name)}` : '';
  };
  const args = model === 'sense'
    ? [arg('sense-voice-model', /^model\.int8\.onnx$/), arg('tokens', /^tokens\.txt$/), '--sense-voice-use-itn=true']
    : model === 'qwen'
      ? [
          arg('qwen3-asr-conv-frontend', /^conv_frontend\.onnx$/), arg('qwen3-asr-encoder', /^encoder.*\.onnx$/),
          arg('qwen3-asr-decoder', /^decoder.*\.onnx$/), arg('qwen3-asr-tokenizer', /^tokenizer$/), '--qwen3-asr-max-new-tokens=256',
        ]
      : [
          arg('encoder', /^encoder.*\.onnx$/), arg('decoder', /^decoder.*\.onnx$/), arg('joiner', /^joiner.*\.onnx$/),
          arg('tokens', /^tokens\.txt$/), ...(model === 'parakeet' ? ['--model-type=nemo_transducer'] : []),
        ];
  return args.every(Boolean) ? args : null;
}

/** The most frequent answer; a tie goes to the language of the previous piece. */
export function voteLanguage(votes: readonly string[], previous: string | null): string | null {
  const count = (lang: string) => votes.filter((v) => v === lang).length;
  const best = Math.max(0, ...votes.map(count));
  if (best === 0) return previous;
  const top = votes.filter((v) => count(v) === best);
  return previous && top.includes(previous) ? previous : top[0]!;
}

export async function transcribe(input: {
  tools: SpeechTools;
  ffmpeg: string;
  ffmpegGuard: readonly string[];
  filePath: string;
  durationSec: number;
  /** Keeps finished pieces, so that an interrupted run continues. */
  outDir: string;
  run: ToolRun;
  onPiece?: (done: number, total: number) => void;
}): Promise<{ segments: SpokenSegment[]; languages: string[]; missingLanguages: string[] }> {
  const { tools, run, outDir } = input;
  const env = { LD_LIBRARY_PATH: tools.libDir };
  const vadModel = `--silero-vad-model=${path.join(tools.modelsDir, 'silero_vad.onnx')}`;
  const languageModel = modelArgsForDetector(path.join(tools.modelsDir, 'language'));
  const argsFor = (language: string) => {
    const model = speechModelFor(language);
    return modelArgs(path.join(tools.modelsDir, model), model);
  };
  const must = async (...args: Parameters<ToolRun>) => {
    const res = await run(...args);
    if (res.exitCode !== 0) throw new Error(res.stderr.slice(-1000) || `${path.basename(args[0])} failed`);
    return res;
  };

  const total = Math.max(1, Math.ceil(input.durationSec / PIECE_SECONDS));
  const segments: SpokenSegment[] = [];
  const languages = new Set<string>();
  const missing = new Set<string>();
  let previous: string | null = null;

  /** Times in the result count from the start of the video. */
  const readPiece = async (from: number, length: number): Promise<Piece> => {
    const wav = path.join(outDir, 'piece.wav');
    const speech = path.join(outDir, 'piece-speech.wav');
    const sample = path.join(outDir, 'piece-sample.wav');
    try {
      await must(input.ffmpeg, [
        '-nostdin', '-v', 'error', '-y', '-threads', '2', ...input.ffmpegGuard,
        '-ss', String(from), '-t', String(length), '-i', input.filePath,
        '-map', '0:a:0', '-af', CLEAN_SOUND, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav,
      ], 180_000);
      fs.rmSync(speech, { force: true });
      await must(tools.vad, [vadModel, wav, speech], 120_000, env);
      const spoken = fs.existsSync(speech) ? fs.statSync(speech).size / WAV_BYTES_PER_SECOND : 0;
      if (spoken < MIN_SPEECH_SECONDS) return { languages: [], segments: [] };

      const starts = spoken <= SAMPLE_SECONDS * 2 ? [0] : [0.15, 0.5, 0.8].map((part) => part * (spoken - SAMPLE_SECONDS));
      const votes: string[] = [];
      for (const start of starts) {
        await must(input.ffmpeg, [
          '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav', '-ss', start.toFixed(1), '-t', String(SAMPLE_SECONDS), '-i', speech, '-c', 'copy', sample,
        ], 30_000);
        const res = await must(tools.detector, [THREADS, ...languageModel, sample], 60_000, env);
        const code = /^\s*([a-z]{2,3})\s*$/m.exec(`${res.stdout}\n${res.stderr}`)?.[1];
        if (code) votes.push(code);
      }
      const mixed = length > PART_SECONDS && new Set(votes).size > 1;
      if (!mixed) {
        const language = voteLanguage(votes, previous);
        if (!language) return { languages: [], segments: [] };
        previous = language;
        const args = argsFor(language);
        if (!args) return { languages: [language], segments: [] };
        // The widest model runs at about half the speed of speech; the others are many times faster.
        const res = await must(tools.recognizer, [THREADS, vadModel, ...args, wav], PIECE_SECONDS * 3000, env);
        return { languages: [language], segments: parseRecognizedSpeech(res.stdout).map((s) => ({ ...s, start: s.start + from })) };
      }
    } finally {
      for (const file of [wav, speech, sample]) fs.rmSync(file, { force: true });
    }
    const whole: Piece = { languages: [], segments: [] };
    for (let start = from; start < Math.min(from + length, input.durationSec); start += PART_SECONDS) {
      const part = await readPiece(start, PART_SECONDS);
      whole.languages.push(...part.languages);
      whole.segments.push(...part.segments);
    }
    return whole;
  };

  for (let i = 0; i < total; i += 1) {
    const saved = path.join(outDir, `speech-${String(i + 1).padStart(3, '0')}.json`);
    let piece: Piece;
    try {
      piece = JSON.parse(fs.readFileSync(saved, 'utf8')) as Piece;
    } catch {
      piece = await readPiece(i * PIECE_SECONDS, PIECE_SECONDS);
      fs.writeFileSync(`${saved}.new`, JSON.stringify(piece), { mode: 0o600 });
      fs.renameSync(`${saved}.new`, saved);
    }
    for (const language of piece.languages) {
      previous = language;
      (argsFor(language) ? languages : missing).add(language);
    }
    segments.push(...piece.segments);
    input.onPiece?.(i + 1, total);
  }
  for (let i = 0; i < total; i += 1) fs.rmSync(path.join(outDir, `speech-${String(i + 1).padStart(3, '0')}.json`), { force: true });
  return { segments, languages: [...languages], missingLanguages: [...missing] };
}

function modelArgsForDetector(dir: string): string[] {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const find = (kind: string) => path.join(dir, names.find((n) => n.includes(kind) && n.endsWith('.onnx')) ?? `tiny-${kind}.int8.onnx`);
  return [`--whisper-encoder=${find('encoder')}`, `--whisper-decoder=${find('decoder')}`];
}
