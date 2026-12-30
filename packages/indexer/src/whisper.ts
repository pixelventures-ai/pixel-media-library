import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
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

export const WHISPER_BIN = process.env.WHISPER_CLI_PATH || 'whisper-cli';
export const WHISPER_MODEL_PATH = resolveDefaultWhisperModelPath();
export const WHISPER_MODEL_LABEL = `whisper.cpp:${path.basename(WHISPER_MODEL_PATH, '.bin')}`;

const HALLUCINATION_PHRASE_RE =
  /^(?:thank you for watching|thanks for watching|closed captioning.*|subtitles by.*|amara\.org.*|please subscribe.*|subscribe to .*)$/i;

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

interface WhisperToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  id?: number;
  p?: number;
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
 * Converts `whisper-cli -ojf` JSON output into whole-word millisecond-accurate timestamps.
 * Handles whisper.cpp `--vad` quirk where `token.offsets` are relative to the VAD-stripped
 * stream instead of the segment's real `[offsets.from, offsets.to]` window by anchoring
 * misplaced token spans back onto the segment's real audio timestamps.
 */
export function parseWhisperJsonToWords(json: unknown, offsetSec = 0): TranscriptWord[] {
  const data = json as WhisperJsonOutput | null | undefined;
  const segments = data?.transcription ?? [];
  const words: TranscriptWord[] = [];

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

    const segWords: TranscriptWord[] = [];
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
        segWords.push({ word: piece, start, end });
      } else {
        const prev = segWords[segWords.length - 1]!;
        prev.word += piece;
        prev.end = Number(Math.max(prev.end, end).toFixed(3));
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

  return words;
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

export async function transcribeVideoWithWhisper(opts: {
  srcPath: string;
  tempDir: string;
  offsetSec?: number;
  durationSec?: number;
}): Promise<{ words: TranscriptWord[]; fullText: string; model: string; elapsedMs: number }> {
  const t0 = Date.now();
  const id = crypto.randomBytes(5).toString('hex');
  const wavPath = path.join(opts.tempDir, `whisper_${id}.wav`);
  const outBase = path.join(opts.tempDir, `whisper_${id}`);
  const outJsonPath = `${outBase}.json`;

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

    try {
      await execFileAsync('ffmpeg', ffArgs, { maxBuffer: 8 * 1024 * 1024 });
    } catch {
      return { words: [], fullText: '', model: WHISPER_MODEL_LABEL, elapsedMs: Date.now() - t0 };
    }

    const st = await fs.stat(wavPath).catch(() => null);
    if (!st || st.size <= 44) {
      return { words: [], fullText: '', model: WHISPER_MODEL_LABEL, elapsedMs: Date.now() - t0 };
    }

    const wArgs = [
      '-m',
      WHISPER_MODEL_PATH,
      '-l',
      'en',
      '-fa',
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
    // NOTE: Do NOT enable `--vad` or cross-segment context (`-mc -1` / long `--prompt`)
    // on full-length videos: `--vad` collapses long gaps and misaligns/drops words,
    // while `-mc -1` + `--prompt` triggers repetition hallucinations on ambient background noise.
    // `-mc 0 -nth 0.60 -et 2.40` on Apple Metal GPU gives exact native timestamps (~39x RT)
    // and zero hallucination loops.

    await execFileAsync(WHISPER_BIN, wArgs, {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15 * 60 * 1000,
    });

    const raw = await fs.readFile(outJsonPath, 'utf8');
    const parsed = JSON.parse(raw);
    const words = parseWhisperJsonToWords(parsed, opts.offsetSec ?? 0);
    const fullText = words.map((w) => w.word).join(' ').trim();
    return {
      words,
      fullText,
      model: WHISPER_MODEL_LABEL,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    await fs.rm(wavPath, { force: true }).catch(() => {});
    await fs.rm(outJsonPath, { force: true }).catch(() => {});
  }
}
