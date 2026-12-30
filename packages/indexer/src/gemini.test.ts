import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEditorialPrompt, extractResponseText } from './gemini.js';

test('extractResponseText handles single JSON text part', () => {
  const out = extractResponseText([{ text: '{"scenes":[{"start_sec":0,"end_sec":5}]}' }]);
  assert.equal(out, '{"scenes":[{"start_sec":0,"end_sec":5}]}');
});

test('extractResponseText concatenates multi-part split JSON after thought/tool parts', () => {
  const out = extractResponseText([
    { thought: true, text: 'thinking about the video...' },
    { functionCall: { name: 'seek', args: { sec: 10 } } },
    { functionResponse: { name: 'seek', response: {} } },
    { text: '{"scenes":[' },
    { text: ']}' },
  ]);
  assert.equal(out, '{"scenes":[]}');
});

test('extractResponseText ignores earlier non-thought text before a tool call in favor of trailing JSON', () => {
  const out = extractResponseText([
    { text: 'Let me inspect the video first.' },
    { functionCall: { name: 'inspect', args: {} } },
    { functionResponse: { name: 'inspect', response: {} } },
    { text: '{"scenes":[{"start_sec":0,' },
    { text: '"end_sec":12}]}' },
  ]);
  assert.equal(out, '{"scenes":[{"start_sec":0,"end_sec":12}]}');
});

test('buildEditorialPrompt uses generic instructions when no profileMarkdown is supplied', () => {
  const prompt = buildEditorialPrompt({
    projectFolder: 'Coastal Shoot',
    subFolder: 'Day 1',
    filename: 'DJI_0042.MP4',
    mediaType: 'video',
    is360: false,
    collection: 'business',
    durationSec: 45,
    chunkOffsetSec: 0,
  });

  assert.doesNotMatch(prompt, /Domain profile/i);
  assert.match(prompt, /visual_score/);
  assert.match(prompt, /hook_score/);
  assert.match(prompt, /transcript/);
});

test('buildEditorialPrompt appends Domain Profile block when profileMarkdown is provided', () => {
  const prompt = buildEditorialPrompt(
    {
      projectFolder: 'Coastal Shoot',
      subFolder: 'Day 1',
      filename: 'DJI_0042.MP4',
      mediaType: 'photo',
      is360: false,
      collection: 'business',
      durationSec: null,
      chunkOffsetSec: 0,
    },
    '## Studio Profile\n- Primary camera: Sony FX3',
  );

  assert.match(prompt, /Domain profile/i);
  assert.match(prompt, /Sony FX3/);
});
