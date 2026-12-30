import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveStatePath } from './state.js';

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
