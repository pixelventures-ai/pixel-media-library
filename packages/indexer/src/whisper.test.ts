import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseWhisperJsonToWords, sliceWordsForWindow } from './whisper.js';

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
