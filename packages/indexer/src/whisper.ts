import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TranscriptWord } from '@pixel-media-library/shared';

const execFileAsync = promisify(execFile);

function resolveDefaultWhisperModelPath(): string {
  if (process.env.WHISPER_MODEL_PATH?.trim()) {
    return process.env.WHISPER_MODEL_PATH.trim().replace(/^~(?=$|\/)/, os.homedir());
  }
  const preferred = path.join(os.homedir(), '.pixel-media/models/ggml-large-v3-turbo-q5_0.bin');
  if (existsSync(preferred)) return preferred;
  const legacy = path.join(os.homedir(), '.media-library/models/ggml-large-v3-turbo-q5_0.bin');
  if (existsSync(legacy)) return legacy;
  return preferred;
}

/** Finds the Silero VAD model (any version) used to tell speech from machine noise. */
function resolveDefaultVadModelPath(): string | null {
  if (process.env.WHISPER_VAD_MODEL_PATH?.trim()) {
    return process.env.WHISPER_VAD_MODEL_PATH.trim().replace(/^~(?=$|\/)/, os.homedir());
  }
  for (const dir of ['.pixel-media/models', '.media-library/models']) {
    const full = path.join(os.homedir(), dir);
    if (!existsSync(full)) continue;
    const found = readdirSync(full)
      .filter((f) => /^ggml-silero-.*\.bin$/.test(f))
      .sort()
      .pop();
    if (found) return path.join(full, found);
  }
  return null;
}

/** whisper.cpp only accepts these names for `-dtw`; longer names must be tried first. */
const DTW_PRESETS = [
  'large.v3.turbo',
  'large.v3',
  'large.v2',
  'large.v1',
  'medium.en',
  'medium',
  'small.en',
  'small',
  'base.en',
  'base',
  'tiny.en',
  'tiny',
];

/** Maps a GGML model file name to its `-dtw` preset, or null when whisper.cpp has none for it. */
export function dtwPresetForModel(modelPath: string): string | null {
  const name = path.basename(modelPath).toLowerCase().replace(/^ggml-/, '').replace(/-/g, '.');
  return DTW_PRESETS.find((p) => name.startsWith(`${p}.`)) ?? null;
}

export const WHISPER_BIN = process.env.WHISPER_CLI_PATH || 'whisper-cli';
export const WHISPER_VAD_BIN = process.env.WHISPER_VAD_CLI_PATH || 'whisper-vad-speech-segments';
export const WHISPER_MODEL_PATH = resolveDefaultWhisperModelPath();
export const WHISPER_VAD_MODEL_PATH = resolveDefaultVadModelPath();
const WHISPER_DTW_PRESET = dtwPresetForModel(WHISPER_MODEL_PATH);

/** Records how a transcript was made, so older ones can be found and redone. */
export function whisperModelLabel(speechFiltered: boolean): string {
  const base = `whisper.cpp:${path.basename(WHISPER_MODEL_PATH, '.bin')}`;
  return `${base}${WHISPER_DTW_PRESET ? '+dtw' : ''}${speechFiltered ? '+vad2' : ''}`;
}

const HALLUCINATION_PHRASE_RE =
  /^(?:thank you for watching|thanks for watching|closed captioning.*|subtitles by.*|amara\.org.*|please subscribe.*|subscribe to .*)$/i;

const WAV_HEADER_BYTES = 44;

let cachedAvailability: boolean | null = null;

export async function isWhisperAvailable(): Promise<boolean> {
  if (cachedAvailability !== null) return cachedAvailability;
  try {
    await fs.access(WHISPER_MODEL_PATH);
    await execFileAsync(WHISPER_BIN, ['--version'], { timeout: 5000 });
    cachedAvailability = true;
  } catch {
    cachedAvailability = false;
  }
  return cachedAvailability;
}

let cachedSpeechFilter: boolean | null = null;

/** True when the VAD tool and its model are installed. Without them Whisper invents speech on noise. */
export async function isSpeechFilterAvailable(): Promise<boolean> {
  if (cachedSpeechFilter !== null) return cachedSpeechFilter;
  try {
    if (!WHISPER_VAD_MODEL_PATH) throw new Error('no VAD model');
    await fs.access(WHISPER_VAD_MODEL_PATH);
    await execFileAsync(WHISPER_VAD_BIN, ['--help'], { timeout: 5000 });
    cachedSpeechFilter = true;
  } catch {
    cachedSpeechFilter = false;
    console.warn(
      '[whisper] Speech filter not found, so noisy clips may get invented words. ' +
        'Install whisper-vad-speech-segments (whisper-cpp) and a ggml-silero model in ~/.pixel-media/models.',
    );
  }
  return cachedSpeechFilter;
}

interface WhisperToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  id?: number;
  p?: number;
  /** DTW time in centiseconds, -1 when not computed. */
  t_dtw?: number;
}

interface WhisperSegment {
  offsets?: { from?: number; to?: number };
  text?: string;
  tokens?: WhisperToken[];
}

interface WhisperJsonOutput {
  transcription?: WhisperSegment[];
}

function isSpecialOrNonSpeechToken(tok: WhisperToken): boolean {
  const txt = (tok.text ?? '').trim();
  if (!txt) return true;
  if (typeof tok.id === 'number' && tok.id >= 50257) return true;
  if (txt.startsWith('[') && txt.endsWith(']')) return true;
  if (txt.startsWith('<|') && txt.endsWith('|>')) return true;
  return false;
}

/**
 * Converts `whisper-cli -ojf` JSON output into whole-word timestamps.
 *
 * With `-dtw`, each word starts at its DTW time (about 0.1s accurate). `token.offsets` alone can be
 * many seconds off around pauses, so they are only used when DTW times are missing.
 *
 * Without DTW it handles whisper.cpp `--vad` quirk where `token.offsets` are relative to the VAD-stripped
 * stream instead of the segment's real `[offsets.from, offsets.to]` window by anchoring
 * misplaced token spans back onto the segment's real audio timestamps.
 */
export function parseWhisperJsonToWords(json: unknown, offsetSec = 0): TranscriptWord[] {
  return parseHeardWords(json, offsetSec).map(({ word, start, end }) => ({ word, start, end }));
}

/** A word plus how sure Whisper was of it, from 0 to 1. */
export interface HeardWord extends TranscriptWord {
  confidence: number;
}

function parseHeardWords(json: unknown, offsetSec: number): HeardWord[] {
  const data = json as WhisperJsonOutput | null | undefined;
  const segments = data?.transcription ?? [];
  const words: HeardWord[] = [];

  for (const seg of segments) {
    const segText = (seg.text ?? '').trim();
    if (segText && HALLUCINATION_PHRASE_RE.test(segText)) continue;
    const segFromMs = Math.max(0, seg.offsets?.from ?? 0);
    const segToMs = Math.max(segFromMs, seg.offsets?.to ?? segFromMs);
    const rawTokens = (seg.tokens ?? []).filter((t) => !isSpecialOrNonSpeechToken(t));
    if (rawTokens.length === 0) continue;

    // Detect VAD-relative token offsets (reset near 0 while segment starts much later)
    const firstFromMs = rawTokens[0]?.offsets?.from ?? segFromMs;
    const lastToMs = rawTokens[rawTokens.length - 1]?.offsets?.to ?? firstFromMs;
    const needsReanchor = firstFromMs < segFromMs - 400 || firstFromMs > segToMs + 400;
    const tokSpan = Math.max(1, lastToMs - firstFromMs);
    const segSpan = Math.max(1, segToMs - segFromMs);
    const useShiftOnly = Math.abs(tokSpan - segSpan) < 800;

    const mapMs = (ms: number): number => {
      if (!needsReanchor) return ms;
      if (useShiftOnly) return segFromMs + (ms - firstFromMs);
      const frac = Math.min(1, Math.max(0, (ms - firstFromMs) / tokSpan));
      return segFromMs + frac * segSpan;
    };

    if (rawTokens.every((t) => (t.t_dtw ?? -1) >= 0)) {
      words.push(...wordsFromDtw(rawTokens, offsetSec));
      continue;
    }

    const segWords: HeardWord[] = [];
    for (const tok of rawTokens) {
      const rawText = tok.text ?? '';
      const startsNewWord = /^\s/.test(rawText) || segWords.length === 0;
      const piece = rawText.trim();
      if (!piece) continue;

      const tFromMs = mapMs(tok.offsets?.from ?? segFromMs);
      const tToMs = mapMs(tok.offsets?.to ?? tFromMs);
      const start = Number(Math.max(0, offsetSec + tFromMs / 1000).toFixed(3));
      const end = Number(Math.max(start, offsetSec + tToMs / 1000).toFixed(3));

      if (startsNewWord) {
        segWords.push({ word: piece, start, end, confidence: tok.p ?? 0 });
      } else {
        const prev = segWords[segWords.length - 1]!;
        prev.word += piece;
        prev.end = Number(Math.max(prev.end, end).toFixed(3));
        prev.confidence = Math.min(prev.confidence, tok.p ?? 0);
      }
    }

    for (const w of segWords) {
      if (!w.word || /^[-–—.,!?;:]+$/.test(w.word)) continue;
      // Whisper occasionally stretches the first word of a segment backward across silence.
      if (w.end - w.start > 1.5) {
        w.start = Number(Math.max(0, w.end - 0.6).toFixed(3));
      }
      words.push(w);
    }
  }

  // DTW gives no end time, so its estimate must not run into the next word.
  for (let i = 0; i < words.length - 1; i++) {
    const w = words[i]!;
    const next = words[i + 1]!;
    if (next.start > w.start && w.end > next.start) w.end = next.start;
  }
  return words;
}

function average(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** Words timed by DTW. The end is estimated from word length and trimmed to the next word by the caller. */
function wordsFromDtw(tokens: WhisperToken[], offsetSec: number): HeardWord[] {
  const out: Array<HeardWord & { pieces: number[] }> = [];
  for (const tok of tokens) {
    const rawText = tok.text ?? '';
    const piece = rawText.trim();
    if (/^\s/.test(rawText) || out.length === 0) {
      const start = Number((offsetSec + tok.t_dtw! / 100).toFixed(3));
      out.push({ word: piece, start, end: start, confidence: 0, pieces: [tok.p ?? 0] });
    } else {
      const word = out[out.length - 1]!;
      word.word += piece;
      word.pieces.push(tok.p ?? 0);
    }
  }
  const spoken = out.filter((w) => !/^[-–—.,!?;:]+$/.test(w.word));
  for (const w of spoken) {
    const letters = w.word.replace(/[^\p{L}\p{N}]/gu, '').length;
    w.end = Number((w.start + 0.08 + 0.04 * Math.max(1, letters)).toFixed(3));
  }
  return spoken.map(({ word, start, end, pieces }) => ({ word, start, end, confidence: average(pieces) }));
}

export interface SpeechRegion {
  start: number;
  end: number;
}

/**
 * Parses `whisper-vad-speech-segments` output into seconds.
 * Some whisper.cpp builds print centiseconds (always whole numbers, `64.00`) and others seconds (`0.64`).
 * Throws on anything unexpected: an unread filter would otherwise look like "no speech" and erase words.
 */
export function parseSpeechRegions(stdout: string, durationSec: number): SpeechRegion[] {
  const expected = stdout.match(/Detected (\d+) speech segment/);
  const raw = [...stdout.matchAll(/start\s*=\s*([\d.]+),\s*end\s*=\s*([\d.]+)/g)].map((m) => ({
    start: Number(m[1]),
    end: Number(m[2]),
  }));
  if (!expected || Number(expected[1]) !== raw.length) {
    throw new Error(`Cannot read speech filter output: ${stdout.slice(0, 120)}`);
  }
  const inCentiseconds = raw.every((r) => Number.isInteger(r.start) && Number.isInteger(r.end));
  const regions = inCentiseconds
    ? raw.map((r) => ({ start: r.start / 100, end: r.end / 100 }))
    : raw;
  if (regions.some((r) => r.end > durationSec + 1)) {
    throw new Error(`Speech filter times run past the end of the audio (${durationSec.toFixed(1)}s)`);
  }
  return regions;
}

/**
 * Filter settings, chosen on 71 real clips: at whisper.cpp's default threshold of 0.5 the filter dropped
 * quiet replies inside conversations. At 0.35 with short pauses bridged it kept them, and still removed
 * the invented text from clips with no speech.
 */
const SPEECH_THRESHOLD = '0.35';
const SPEECH_PAUSE_SEC = 5;
const SPEECH_EDGE_SEC = 0.3;

/** Drops words Whisper "heard" where there is no speech. A short pause in a conversation counts as speech. */
export function keepWordsInSpeech(words: TranscriptWord[], regions: SpeechRegion[]): TranscriptWord[] {
  const spans: SpeechRegion[] = [];
  for (const r of regions) {
    const last = spans[spans.length - 1];
    if (last && r.start - last.end <= SPEECH_PAUSE_SEC) last.end = Math.max(last.end, r.end);
    else spans.push({ ...r });
  }
  return words.filter((w) =>
    spans.some((r) => w.start >= r.start - SPEECH_EDGE_SEC && w.start <= r.end + SPEECH_EDGE_SEC),
  );
}

/**
 * The filter misses quiet talk far from the camera. A dropped sentence comes back when Whisper was sure
 * of it, there is real talk within a minute, and it is neither a loop nor one of Whisper's stock lines.
 * Checked on 119 real clips: it restored the quiet talk and no invented words in the 41 without speech.
 */
const RESCUE_CONFIDENCE = 0.7;
const RESCUE_NEAR_SEC = 60;
const RESCUE_MIN_WORDS = 3;
const STOCK_LINE_RE =
  /\b(thank you|thanks for|going to go|next (video|episode|one|day|step)|be right back|see you|let's (go|do|get started)|i don't know|i'm sorry|going to (do|put|get|be|take|make|show|have)|we'll be|subscribe|music)\b/;

const plainWord = (w: string): string => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** Splits at end punctuation and at pauses over 4 seconds. Returns word positions. */
function splitSentences(words: HeardWord[]): number[][] {
  const out: number[][] = [];
  let current: number[] = [];
  words.forEach((w, i) => {
    current.push(i);
    const next = words[i + 1];
    if (/[.?!]$/.test(w.word) || !next || next.start - w.start > 4) {
      out.push(current);
      current = [];
    }
  });
  return out;
}

/** Words that were really spoken: those inside speech, plus confident sentences the filter missed. */
export function keepSpokenWords(heard: HeardWord[], regions: SpeechRegion[]): TranscriptWord[] {
  const inSpeech = new Set<TranscriptWord>(keepWordsInSpeech(heard, regions));
  const plain = heard.map((w) => plainWord(w.word));
  const count = (keys: string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const threeAt = (i: number): string => plain.slice(i, i + 3).join(' ');
  const threes = count(plain.slice(0, -2).map((_, i) => threeAt(i)));

  for (const sentence of splitSentences(heard)) {
    if (sentence.length < RESCUE_MIN_WORDS || sentence.every((i) => inSpeech.has(heard[i]!))) continue;
    if (STOCK_LINE_RE.test(sentence.map((i) => plain[i]).join(' '))) continue;
    if (sentence.slice(0, -2).some((i) => threes.get(threeAt(i))! > 1)) continue;
    if (average(sentence.map((i) => heard[i]!.confidence)) < RESCUE_CONFIDENCE) continue;
    const from = heard[sentence[0]!]!.start;
    const to = heard[sentence[sentence.length - 1]!]!.start;
    if (!regions.some((r) => r.start - RESCUE_NEAR_SEC <= to && from <= r.end + RESCUE_NEAR_SEC)) continue;
    for (const i of sentence) inSpeech.add(heard[i]!);
  }
  return heard
    .filter((w) => inSpeech.has(w))
    .map(({ word, start, end }) => ({ word, start, end }));
}

/**
 * Decides what a scene's transcript becomes after its video is transcribed again.
 * When nothing is heard, old Whisper text is cleared (it was invented), but text that came from
 * Gemini, which listens to the clip itself, is kept.
 */
export function resolveBackfilledTranscript(
  old: { transcript: string; hadWhisperWords: boolean; hasSpeech: boolean },
  sliced: { words: TranscriptWord[]; text: string },
): { transcript: string; words: TranscriptWord[] | null; hasSpeech: boolean } {
  if (sliced.words.length > 0) {
    return { transcript: sliced.text, words: sliced.words, hasSpeech: true };
  }
  if (old.hadWhisperWords) return { transcript: '', words: null, hasSpeech: false };
  return { transcript: old.transcript, words: null, hasSpeech: old.hasSpeech };
}

export function sliceWordsForWindow(
  words: TranscriptWord[],
  startSec: number,
  endSec: number,
): { words: TranscriptWord[]; text: string } {
  if (!words.length) return { words: [], text: '' };
  const lo = Math.max(0, startSec - 0.15);
  const hi = endSec > startSec ? endSec + 0.15 : startSec + 0.15;
  const sliced = words.filter((w) => {
    const mid = (w.start + w.end) / 2;
    return mid >= lo && mid <= hi;
  });
  return {
    words: sliced,
    text: sliced.map((w) => w.word).join(' ').trim(),
  };
}

/** Throws when the file cannot be read, so an unplugged drive is never mistaken for a silent video. */
async function hasAudioStream(srcPath: string): Promise<boolean> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'a',
    '-show_entries',
    'stream=index',
    '-of',
    'csv=p=0',
    srcPath,
  ]);
  return stdout.trim().length > 0;
}

export async function transcribeVideoWithWhisper(opts: {
  srcPath: string;
  tempDir: string;
  offsetSec?: number;
  durationSec?: number;
}): Promise<{
  words: TranscriptWord[];
  fullText: string;
  model: string;
  elapsedMs: number;
}> {
  const t0 = Date.now();
  const id = crypto.randomBytes(5).toString('hex');
  const wavPath = path.join(opts.tempDir, `whisper_${id}.wav`);
  const outBase = path.join(opts.tempDir, `whisper_${id}`);
  const outJsonPath = `${outBase}.json`;

  const filterSpeech = await isSpeechFilterAvailable();
  const model = whisperModelLabel(filterSpeech);
  const silent = () => ({ words: [], fullText: '', model, elapsedMs: Date.now() - t0 });

  if (!(await hasAudioStream(opts.srcPath))) return silent();
  await fs.mkdir(opts.tempDir, { recursive: true });

  try {
    const ffArgs = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (opts.offsetSec && opts.offsetSec > 0) {
      ffArgs.push('-ss', opts.offsetSec.toFixed(2));
    }
    ffArgs.push('-i', opts.srcPath);
    if (opts.durationSec && opts.durationSec > 0) {
      ffArgs.push('-t', opts.durationSec.toFixed(2));
    }
    ffArgs.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath);

    await execFileAsync('ffmpeg', ffArgs, { maxBuffer: 8 * 1024 * 1024 });
    const { size } = await fs.stat(wavPath);
    if (size <= WAV_HEADER_BYTES) return silent();
    const audioSec = (size - WAV_HEADER_BYTES) / (16000 * 2);

    const wArgs = [
      '-m',
      WHISPER_MODEL_PATH,
      '-l',
      'en',
      // Flash attention turns DTW off inside whisper.cpp, so the two flags must change together.
      ...(WHISPER_DTW_PRESET ? ['-nfa', '-dtw', WHISPER_DTW_PRESET] : ['-fa']),
      '-sns',
      '-mc',
      '0',
      '-nth',
      '0.60',
      '-et',
      '2.40',
      '-ojf',
      '-of',
      outBase,
      '-f',
      wavPath,
    ];
    // Do NOT pass `--vad` to whisper-cli: combined with `-dtw` it shifts times by up to 35s. The filter
    // runs as its own step and removes words afterwards, which keeps the DTW times intact.
    // `-mc -1` / long `--prompt` also stay off: they cause repetition loops on background noise.
    const [, vad] = await Promise.all([
      execFileAsync(WHISPER_BIN, wArgs, { maxBuffer: 16 * 1024 * 1024, timeout: 15 * 60 * 1000 }),
      filterSpeech
        ? execFileAsync(
            WHISPER_VAD_BIN,
            ['-vm', WHISPER_VAD_MODEL_PATH!, '-vt', SPEECH_THRESHOLD, '-f', wavPath, '-np'],
            { maxBuffer: 16 * 1024 * 1024, timeout: 15 * 60 * 1000 },
          )
        : null,
    ]);

    const offsetSec = opts.offsetSec ?? 0;
    const heard = parseHeardWords(JSON.parse(await fs.readFile(outJsonPath, 'utf8')), offsetSec);
    const words = vad
      ? keepSpokenWords(
          heard,
          parseSpeechRegions(vad.stdout, audioSec).map((r) => ({
            start: r.start + offsetSec,
            end: r.end + offsetSec,
          })),
        )
      : heard.map(({ word, start, end }) => ({ word, start, end }));
    return {
      words,
      fullText: words.map((w) => w.word).join(' ').trim(),
      model,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    await fs.rm(wavPath, { force: true }).catch(() => {});
    await fs.rm(outJsonPath, { force: true }).catch(() => {});
  }
}
