import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import {
  fileIsBack,
  isGoneForGood,
  loadState,
  resolveStatePath,
  saveState,
  type LocalIndexerState,
} from './state.js';

test('resolveStatePath honors PIXEL_MEDIA_STATE_PATH env override over config.statePath', () => {
  const resolved = resolveStatePath(
    { statePath: '/tmp/config-state.json' },
    { PIXEL_MEDIA_STATE_PATH: '/tmp/env-state.json' },
  );
  assert.equal(resolved, '/tmp/env-state.json');
});

test('resolveStatePath defaults to ~/.pixel-media/state.json when unset', () => {
  const resolved = resolveStatePath(undefined, {});
  assert.equal(resolved, path.join(os.homedir(), '.pixel-media', 'state.json'));
});

describe('files that disappear', () => {
  const day = 86_400_000;
  const fresh = (): LocalIndexerState => ({ version: 1, knownPaths: {}, indexedHashes: {}, activeBatches: [] });

  it('keeps the analysis of a missing file until it has been gone for 30 days', () => {
    const state = fresh();
    const t0 = Date.parse('2027-01-01T00:00:00Z');
    assert.equal(isGoneForGood(state, '/m/a.mp4', t0), false);
    assert.equal(isGoneForGood(state, '/m/a.mp4', t0 + 29 * day), false);
    assert.equal(isGoneForGood(state, '/m/a.mp4', t0 + 30 * day), true);
  });

  it('starts over when the file came back in between', () => {
    const state = fresh();
    const t0 = Date.parse('2027-01-01T00:00:00Z');
    isGoneForGood(state, '/m/a.mp4', t0);
    fileIsBack(state, '/m/a.mp4');
    assert.equal(isGoneForGood(state, '/m/a.mp4', t0 + 40 * day), false);
  });

  it('remembers missing files across restarts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'state-missing-'));
    try {
      const file = path.join(dir, 'state.json');
      const state = fresh();
      isGoneForGood(state, '/m/a.mp4', 0);
      await saveState(state, file);
      assert.equal(isGoneForGood(await loadState(file), '/m/a.mp4', 31 * day), true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
