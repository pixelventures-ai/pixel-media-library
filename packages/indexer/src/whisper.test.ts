import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  dtwPresetForModel,
  keepSpokenWords,
  keepWordsInSpeech,
  parseSpeechRegions,
  parseWhisperJsonToWords,
  resolveBackfilledTranscript,
  sliceWordsForWindow,
  transcribeVideoWithWhisper,
} from './whisper.js';

describe('whisper.cpp parser & window slicing', () => {
  it('merges BPE subwords, skips special tokens, and re-anchors VAD-relative offsets', () => {
    const sample = {
      transcription: [
        {
          offsets: { from: 15360, to: 18750 },
          text: " The bummer is I'm short.",
          tokens: [
            { text: '[_BEG_]', id: 50365, offsets: { from: 0, to: 0 } },
            { text: ' The', id: 440, offsets: { from: 40, to: 150 } },
            { text: ' bum', id: 13309, offsets: { from: 150, to: 300 } },
            { text: 'mer', id: 936, offsets: { from: 300, to: 450 } },
            { text: ' is', id: 307, offsets: { from: 450, to: 550 } },
            { text: ' I', id: 286, offsets: { from: 550, to: 650 } },
            { text: "'m", id: 478, offsets: { from: 650, to: 800 } },
            { text: ' short', id: 2099, offsets: { from: 800, to: 1100 } },
            { text: '.', id: 13, offsets: { from: 1100, to: 1150 } },
            { text: '[BLANK_AUDIO]', id: 50366, offsets: { from: 1150, to: 1200 } },
          ],
        },
      ],
    };

    const words = parseWhisperJsonToWords(sample, 0);
    assert.deepEqual(
      words.map((w) => w.word),
      ['The', 'bummer', 'is', "I'm", 'short.'],
    );
    assert.ok(words[0]!.start >= 15.3 && words[0]!.start <= 15.5, `start=${words[0]!.start}`);
    assert.ok(
      words[words.length - 1]!.end >= 18.6 && words[words.length - 1]!.end <= 18.8,
      `end=${words[words.length - 1]!.end}`,
    );
  });

  it('clamps leading-silence stretch on a single word over 1.5s', () => {
    const sample = {
      transcription: [
        {
          offsets: { from: 0, to: 12500 },
          tokens: [
            { text: ' Wow', id: 100, offsets: { from: 140, to: 11990 } },
            { text: ' nice', id: 200, offsets: { from: 12000, to: 12400 } },
          ],
        },
      ],
    };
    const words = parseWhisperJsonToWords(sample, 0);
    assert.equal(words[0]!.start, 11.39);
    assert.equal(words[0]!.end, 11.99);
    assert.equal(words[1]!.start, 12);
  });

  it('preserves native offsets when VAD re-anchoring is not needed and applies base offsetSec', () => {
    const sample = {
      transcription: [
        {
          offsets: { from: 19820, to: 21000 },
          tokens: [
            { text: ' Yep', id: 100, offsets: { from: 19960, to: 20050 } },
            { text: ',', id: 11, offsets: { from: 20050, to: 20120 } },
            { text: ' Walnut', id: 200, offsets: { from: 20200, to: 20600 } },
          ],
        },
      ],
    };

    const words = parseWhisperJsonToWords(sample, 10);
    assert.deepEqual(words, [
      { word: 'Yep,', start: 29.96, end: 30.12 },
      { word: 'Walnut', start: 30.2, end: 30.6 },
    ]);
  });

  it('slices words cleanly by midpoint within scene window', () => {
    const words = [
      { word: 'One', start: 1.0, end: 1.4 },
      { word: 'Two', start: 5.0, end: 5.4 },
      { word: 'Three', start: 5.5, end: 5.9 },
      { word: 'Four', start: 12.0, end: 12.5 },
    ];
    const sliced = sliceWordsForWindow(words, 4.8, 6.2);
    assert.equal(sliced.text, 'Two Three');
    assert.equal(sliced.words.length, 2);
  });
});

describe('precise word timing (DTW)', () => {
  const tok = (text: string, id: number, from: number, to: number, t_dtw: number) => ({
    text,
    id,
    offsets: { from, to },
    t_dtw,
  });

  it('starts a word at its DTW time, not at the stretched segment offset', () => {
    const words = parseWhisperJsonToWords({
      transcription: [
        {
          offsets: { from: 30000, to: 60000 },
          text: ' Alright, I have',
          tokens: [
            tok('[_BEG_]', 50365, 30000, 30000, -1),
            tok(' Alright', 2798, 30000, 59000, 5922),
            tok(',', 11, 59000, 59280, 5930),
            tok(' I', 286, 59280, 59360, 5930),
            tok(' have', 362, 59360, 59500, 5950),
          ],
        },
      ],
    });
    assert.deepEqual(
      words.map((w) => [w.word, w.start]),
      [
        ['Alright,', 59.22],
        ['I', 59.3],
        ['have', 59.5],
      ],
    );
  });

  it('never stretches a word across the pause after it', () => {
    const [first, second] = parseWhisperJsonToWords({
      transcription: [
        {
          offsets: { from: 0, to: 9000 },
          tokens: [tok(' walnut', 1, 0, 7000, 100), tok(' board', 2, 7000, 9000, 800)],
        },
      ],
    });
    assert.ok(first!.end > first!.start && first!.end <= 1.5, `end=${first!.end}`);
    assert.ok(second!.end > second!.start);
  });

  it('ends a word by the time the next one starts', () => {
    const [a, b] = parseWhisperJsonToWords({
      transcription: [
        {
          offsets: { from: 0, to: 900 },
          tokens: [tok(' edgebanding', 1, 0, 800, 10), tok(' it', 2, 800, 900, 30)],
        },
      ],
    });
    assert.ok(a!.end <= b!.start, `${a!.end} <= ${b!.start}`);
  });

  it('adds the clip offset to DTW times', () => {
    const [w] = parseWhisperJsonToWords(
      { transcription: [{ offsets: { from: 0, to: 900 }, tokens: [tok(' Yep', 1, 0, 800, 50)] }] },
      1200,
    );
    assert.equal(w!.start, 1200.5);
  });

  it('picks the DTW preset from the model file name, or none when it is unknown', () => {
    assert.equal(dtwPresetForModel('/m/ggml-large-v3-turbo-q5_0.bin'), 'large.v3.turbo');
    assert.equal(dtwPresetForModel('/m/ggml-large-v3.bin'), 'large.v3');
    assert.equal(dtwPresetForModel('/m/ggml-base.en-q5_1.bin'), 'base.en');
    assert.equal(dtwPresetForModel('/m/ggml-small.bin'), 'small');
    assert.equal(dtwPresetForModel('/m/my-finetune.bin'), null);
  });
});

describe('speech filter (VAD)', () => {
  it('reads speech times printed in centiseconds', () => {
    const out =
      'Detected 2 speech segments:\nSpeech segment 0: start = 64.00, end = 304.00\nSpeech segment 1: start = 3034.00, end = 3085.00\n';
    assert.deepEqual(parseSpeechRegions(out, 180), [
      { start: 0.64, end: 3.04 },
      { start: 30.34, end: 30.85 },
    ]);
  });

  it('reads speech times printed in seconds by other whisper.cpp builds', () => {
    const out = 'Detected 1 speech segments:\nSpeech segment 0: start = 0.29, end = 2.21\n';
    assert.deepEqual(parseSpeechRegions(out, 11), [{ start: 0.29, end: 2.21 }]);
  });

  it('does not mistake centiseconds for seconds when a long video only has speech at the start', () => {
    const out = 'Detected 1 speech segments:\nSpeech segment 0: start = 100.00, end = 2000.00\n';
    assert.deepEqual(parseSpeechRegions(out, 5100), [{ start: 1, end: 20 }]);
  });

  it('returns no regions when the filter reports none', () => {
    assert.deepEqual(parseSpeechRegions('Detected 0 speech segments:\n', 60), []);
  });

  it('refuses output it cannot read, so a changed tool never erases real speech', () => {
    assert.throws(() => parseSpeechRegions('something else entirely', 60), /speech filter/i);
    assert.throws(
      () => parseSpeechRegions('Detected 3 speech segments:\nsegment zero 1-2\n', 60),
      /speech filter/i,
    );
  });

  it('drops words heard outside speech and keeps words at the edge of it', () => {
    const words = [
      { word: 'Thank', start: 12, end: 12.2 },
      { word: 'walnut', start: 20.0, end: 20.3 },
      { word: 'veneer', start: 21.2, end: 21.5 },
      { word: 'you.', start: 40, end: 40.2 },
    ];
    const kept = keepWordsInSpeech(words, [{ start: 20.2, end: 21.0 }]);
    assert.deepEqual(
      kept.map((w) => w.word),
      ['walnut', 'veneer'],
    );
  });

  it('keeps quiet words in a short pause of a conversation but not in a long silence', () => {
    const words = [
      { word: 'quiet', start: 4, end: 4.2 },
      { word: 'Thank', start: 20, end: 20.2 },
    ];
    const speech = [
      { start: 0.4, end: 1.6 },
      { start: 5.8, end: 9 },
      { start: 40, end: 42 },
    ];
    assert.deepEqual(
      keepWordsInSpeech(words, speech).map((w) => w.word),
      ['quiet'],
    );
  });
});

describe('quiet talk the filter missed', () => {
  const say = (text: string, start: number, confidence = 0.9) =>
    text.split(' ').map((word, i) => ({ word, start: start + i * 0.3, end: start + i * 0.3 + 0.2, confidence }));
  const talkAt = [{ start: 100, end: 110 }];
  const text = (words: Array<{ word: string }>) => words.map((w) => w.word).join(' ');

  it('keeps a confident sentence when real talk is nearby', () => {
    const heard = [...say('Let me get the ladder.', 90), ...say('Hold it there.', 103)];
    assert.equal(text(keepSpokenWords(heard, talkAt)), 'Let me get the ladder. Hold it there.');
  });

  it('drops a sentence Whisper was unsure about', () => {
    assert.equal(text(keepSpokenWords(say('Let me get the ladder.', 90, 0.5), talkAt)), '');
  });

  it('drops a sentence far from any talk', () => {
    assert.equal(text(keepSpokenWords(say('Let me get the ladder.', 300), talkAt)), '');
  });

  it('drops loops, even confident ones', () => {
    const heard = [...say('Put it in the bag.', 80), ...say('Put it in the bag.', 85), ...say('Now put it in the bag again.', 90)];
    assert.equal(text(keepSpokenWords(heard, talkAt)), '');
  });

  it('drops the stock lines Whisper makes up', () => {
    const heard = [...say('Thank you very much.', 80), ...say("I'm going to go to the next video.", 85), ...say("We'll be right back.", 95)];
    assert.equal(text(keepSpokenWords(heard, talkAt)), '');
  });

  it('drops everything when the clip has no talk at all', () => {
    assert.equal(text(keepSpokenWords(say('Let me get the ladder.', 90), [])), '');
  });

  it('does not leak the confidence into saved words', () => {
    assert.deepEqual(Object.keys(keepSpokenWords(say('Hold it there.', 103), talkAt)[0]!), ['word', 'start', 'end']);
  });
});

describe('replacing an old transcript', () => {
  const heard = { words: [{ word: 'Cut', start: 1, end: 1.2 }], text: 'Cut' };
  const nothing = { words: [], text: '' };

  it('uses the new words when there are some', () => {
    assert.deepEqual(
      resolveBackfilledTranscript(
        { transcript: 'Thank you.', hadWhisperWords: true, hasSpeech: true },
        heard,
      ),
      { transcript: 'Cut', words: heard.words, hasSpeech: true },
    );
  });

  it('clears invented Whisper text when the new run hears no speech', () => {
    assert.deepEqual(
      resolveBackfilledTranscript(
        { transcript: 'Thank you.', hadWhisperWords: true, hasSpeech: true },
        nothing,
      ),
      { transcript: '', words: null, hasSpeech: false },
    );
  });

  it('keeps text that came from Gemini rather than Whisper', () => {
    assert.deepEqual(
      resolveBackfilledTranscript(
        { transcript: 'Fixed shelves.', hadWhisperWords: false, hasSpeech: true },
        nothing,
      ),
      { transcript: 'Fixed shelves.', words: null, hasSpeech: true },
    );
  });
});

describe('unreadable source files', () => {
  it('fails instead of reporting an empty transcript when the file is missing', async () => {
    await assert.rejects(
      transcribeVideoWithWhisper({
        srcPath: '/nonexistent/unplugged-drive/clip.mp4',
        tempDir: os.tmpdir(),
      }),
    );
  });
});
