import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadLibraryConfig, loadProfileMarkdown } from './config.js';

describe('loadLibraryConfig & loadProfileMarkdown', () => {
  it('returns clean defaults when pixel-media.config.json and profile.md are absent', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pml-cfg-empty-'));
    try {
      const cfg = await loadLibraryConfig({ cwd: tmpDir, env: {} });
      assert.deepEqual(cfg.personalPathSegments, ['personal']);
      assert.deepEqual(cfg.ignoreDirNames, []);
      assert.deepEqual(cfg.unwrapRules, []);
      assert.deepEqual(cfg.mediaRoots, []);
      assert.equal(cfg.brandName, 'Pixel Media');
      assert.equal(cfg.statePath, path.join(os.homedir(), '.pixel-media', 'state.json'));

      const profile = await loadProfileMarkdown(cfg, { cwd: tmpDir });
      assert.equal(profile, '');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects PIXEL_MEDIA_STATE_PATH and MEDIA_ROOTS env overrides over config file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pml-cfg-env-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'pixel-media.config.json'),
        JSON.stringify({
          mediaRoots: ['/Volumes/FromConfig'],
          statePath: '/tmp/from-config-state.json',
        }),
      );
      const cfg = await loadLibraryConfig({
        cwd: tmpDir,
        env: {
          MEDIA_ROOTS: '/Volumes/FromEnvA, /Volumes/FromEnvB',
          PIXEL_MEDIA_STATE_PATH: '/tmp/from-env-state.json',
        },
      });
      assert.deepEqual(cfg.mediaRoots, ['/Volumes/FromEnvA', '/Volumes/FromEnvB']);
      assert.equal(cfg.statePath, '/tmp/from-env-state.json');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads custom personalPathSegments, ignoreDirNames, unwrapRules, postExportCommand, and profile.md', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pml-cfg-custom-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'pixel-media.config.json'),
        JSON.stringify({
          mediaRoots: ['/Volumes/Archive'],
          ignoreDirNames: ['ScratchDir'],
          personalPathSegments: ['Personal', 'Family'],
          unwrapRules: [{ prefixSegments: ['Archive', 'Media'] }],
          brandName: 'Acme Films',
          profilePath: 'profile.md',
          postExportCommand: 'node render.js',
        }),
      );
      await fs.writeFile(path.join(tmpDir, 'profile.md'), '# Profile\nSony FX3 + Mavic 3\n');

      const cfg = await loadLibraryConfig({ cwd: tmpDir, env: {} });
      assert.deepEqual(cfg.mediaRoots, ['/Volumes/Archive']);
      assert.deepEqual(cfg.ignoreDirNames, ['ScratchDir']);
      assert.deepEqual(cfg.personalPathSegments, ['personal', 'family']);
      assert.deepEqual(cfg.unwrapRules, [{ prefixSegments: ['Archive', 'Media'] }]);
      assert.equal(cfg.brandName, 'Acme Films');
      assert.equal(cfg.postExportCommand, 'node render.js');

      const profile = await loadProfileMarkdown(cfg, { cwd: tmpDir });
      assert.match(profile, /Sony FX3/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
