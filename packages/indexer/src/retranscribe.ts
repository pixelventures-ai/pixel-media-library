import fs from 'node:fs/promises';
import path from 'node:path';
import type { TranscriptWord } from '@pixel-media-library/shared';
import { resolveBackfilledTranscript, sliceWordsForWindow } from './whisper.js';

/** Everything `transcribe` overwrites for one video, so a run can be undone with `transcribe-restore`. */
export interface TranscriptBackupEntry {
  assetId: string;
  localPath: string;
  transcriptWords: TranscriptWord[] | null;
  transcriptModel: string | null;
  scenes: Array<{
    id: string;
    transcript: string;
    transcriptWords: TranscriptWord[] | null;
    hasSpeech: boolean;
    textEmbedding: number[] | null;
  }>;
}

export interface SceneTranscriptPlan {
  transcript: string;
  words: TranscriptWord[] | null;
  hasSpeech: boolean;
  /** The searchable text is different, so the scene needs a new text embedding. */
  textChanged: boolean;
  /** Anything at all is different, including word timing. */
  changed: boolean;
}

function sameWords(a: TranscriptWord[] | null, b: TranscriptWord[] | null): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.length === b.length &&
    a.every((w, i) => w.word === b[i]!.word && w.start === b[i]!.start && w.end === b[i]!.end)
  );
}

export function planSceneTranscript(
  scene: {
    startSec: number;
    endSec: number;
    transcript: string;
    transcriptWords: TranscriptWord[] | null;
    hasSpeech: boolean;
  },
  words: TranscriptWord[],
): SceneTranscriptPlan {
  const next = resolveBackfilledTranscript(
    {
      transcript: scene.transcript,
      hadWhisperWords: (scene.transcriptWords?.length ?? 0) > 0,
      hasSpeech: scene.hasSpeech,
    },
    sliceWordsForWindow(words, scene.startSec, scene.endSec),
  );
  const textChanged = next.transcript !== scene.transcript;
  return {
    ...next,
    textChanged,
    changed:
      textChanged ||
      next.hasSpeech !== scene.hasSpeech ||
      !sameWords(next.words, scene.transcriptWords),
  };
}

export async function appendTranscriptBackup(file: string, entry: TranscriptBackupEntry): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${JSON.stringify(entry)}\n`);
}

export async function readTranscriptBackup(file: string): Promise<TranscriptBackupEntry[]> {
  const raw = await fs.readFile(file, 'utf8');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TranscriptBackupEntry);
}

/** Finished transcripts are kept by recipe and file fingerprint, so a stopped run picks up where it left off. */
function cachePath(dir: string, model: string, contentHash: string): string {
  return path.join(dir, model.replace(/[^\w.+-]/g, '_'), `${contentHash}.json`);
}

export async function writeCachedTranscript(
  dir: string,
  model: string,
  contentHash: string,
  words: TranscriptWord[],
): Promise<void> {
  const file = cachePath(dir, model, contentHash);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, JSON.stringify(words));
  await fs.rename(`${file}.tmp`, file);
}

export async function readCachedTranscript(
  dir: string,
  model: string,
  contentHash: string,
): Promise<TranscriptWord[] | null> {
  try {
    return JSON.parse(await fs.readFile(cachePath(dir, model, contentHash), 'utf8')) as TranscriptWord[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function assertFreeDisk(dir: string, minFreeGb: number): Promise<void> {
  const st = await fs.statfs(dir);
  const freeGb = (st.bavail * st.bsize) / 1e9;
  if (freeGb < minFreeGb) {
    throw new Error(
      `Only ${freeGb.toFixed(0)} GB free, below the ${minFreeGb} GB limit. Stopped before using more disk.`,
    );
  }
}

/**
 * Runs `fn` over every item, at most `limit` at once. On a failure it starts nothing new and throws only
 * after running work has settled, so nothing is still writing when the caller moves on.
 */
export async function forEachLimited<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: { err: unknown } | null = null;
  const worker = async () => {
    while (next < items.length && !failure) {
      try {
        await fn(items[next++]!);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { err: unknown }).err;
}
