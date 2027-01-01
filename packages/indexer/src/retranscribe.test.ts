import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appendTranscriptBackup,
  assertFreeDisk,
  forEachLimited,
  planSceneTranscript,
  readCachedTranscript,
  readTranscriptBackup,
  writeCachedTranscript,
  type TranscriptBackupEntry,
} from './retranscribe.js';

const word = (w: string, start: number) => ({ word: w, start, end: start + 0.2 });

describe('planning a scene update', () => {
  const scene = {
    startSec: 10,
    endSec: 20,
    transcript: 'Thank you.',
    transcriptWords: [word('Thank', 12), word('you.', 12.4)],
    hasSpeech: true,
  };

  it('clears invented text and asks for a new search entry', () => {
    const plan = planSceneTranscript(scene, [word('Walnut', 30)]);
    assert.deepEqual(plan, {
      transcript: '',
      words: null,
      hasSpeech: false,
      textChanged: true,
      changed: true,
    });
  });

  it('updates only the timing when the words are the same', () => {
    const plan = planSceneTranscript(scene, [word('Thank', 15), word('you.', 15.3)]);
    assert.equal(plan.textChanged, false);
    assert.equal(plan.changed, true);
    assert.equal(plan.words![0]!.start, 15);
  });

  it('leaves a scene alone when nothing is different', () => {
    const plan = planSceneTranscript(scene, scene.transcriptWords);
    assert.equal(plan.changed, false);
  });
});

describe('saving scenes a few at a time', () => {
  it('handles every item and never runs more than the limit at once', async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await forEachLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 2));
      done.push(n);
      running--;
    });
    assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(peak, 3);
  });

  it('reports a failure only after the work already started has settled', async () => {
    const settled: number[] = [];
    await assert.rejects(
      forEachLimited([1, 2], 2, async (n) => {
        if (n === 1) throw new Error('network down');
        await new Promise((r) => setTimeout(r, 5));
        settled.push(n);
      }),
      /network down/,
    );
    assert.deepEqual(settled, [2]);
  });
});

describe('transcript files on disk', () => {
  let dir: string;
  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'retranscribe-test-'));
  });
  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('gives back every backed-up value exactly, including the search vector', async () => {
    const file = path.join(dir, 'nested', 'backup.jsonl');
    const entry = (id: string): TranscriptBackupEntry => ({
      assetId: id,
      localPath: `/media/${id} "quoted"\nname.mp4`,
      transcriptWords: [word('Thank', 1)],
      transcriptModel: 'whisper.cpp:old',
      scenes: [
        {
          id: `${id}-s0`,
          transcript: 'Thank',
          transcriptWords: null,
          hasSpeech: true,
          textEmbedding: [0.125, -0.5],
        },
      ],
    });
    await appendTranscriptBackup(file, entry('a'));
    await appendTranscriptBackup(file, entry('b'));
    assert.deepEqual(await readTranscriptBackup(file), [entry('a'), entry('b')]);
  });

  it('reuses a finished transcript only for the same recipe', async () => {
    await writeCachedTranscript(dir, 'whisper.cpp:m+dtw+vad', 'hash1', [word('Cut', 1)]);
    assert.deepEqual(await readCachedTranscript(dir, 'whisper.cpp:m+dtw+vad', 'hash1'), [word('Cut', 1)]);
    assert.equal(await readCachedTranscript(dir, 'whisper.cpp:m', 'hash1'), null);
    assert.equal(await readCachedTranscript(dir, 'whisper.cpp:m+dtw+vad', 'hash2'), null);
  });

  it('remembers that a video was silent', async () => {
    await writeCachedTranscript(dir, 'r', 'silent', []);
    assert.deepEqual(await readCachedTranscript(dir, 'r', 'silent'), []);
  });

  it('stops when the disk is below the limit', async () => {
    await assertFreeDisk(dir, 0);
    await assert.rejects(assertFreeDisk(dir, 1_000_000), /free/i);
  });
});
