import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildFcpxml } from './fcpxml.js';
import { runPostExportCommand, writeExportManifest, type ExportManifest } from './engine.js';

describe('@pixel-media-library/exporter', () => {
  it('package.json contains zero remotion or react dependencies', async () => {
    const pkgRaw = await fs.readFile(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    for (const dep of allDeps) {
      assert.equal(/remotion|^react$/i.test(dep), false, `Unexpected dependency: ${dep}`);
    }
  });

  it('buildFcpxml generates valid FCPXML 1.10 with file:// URLs and no studio hardcoding', () => {
    const xml = buildFcpxml({
      title: 'Coastal Highlight Reel',
      width: 1080,
      height: 1920,
      fps: 30,
      clips: [
        {
          id: 'scene-1',
          name: 'Drone shot over cliffs',
          localPath: '/Volumes/MyMediaDrive/Coastal/DJI_001.MP4',
          sourceDurationSec: 45,
          trimStartSec: 5,
          trimEndSec: 12,
          hasAudio: true,
          width: 1080,
          height: 1920,
        },
      ],
    });

    assert.match(xml, /<fcpxml version="1\.10">/);
    assert.match(xml, /file:\/\/\/Volumes\/MyMediaDrive\/Coastal\/DJI_001\.MP4/);
    assert.match(xml, /Coastal Highlight Reel/);
    assert.match(xml, /Pixel Media Exports/);
  });

  it('writeExportManifest writes parseable edit-plan.json preserving clips and whisper captions', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pml-exp-manifest-'));
    try {
      const manifest: ExportManifest = {
        editPlanId: '00000000-0000-0000-0000-000000000001',
        title: 'Harbor Sunset',
        platform: 'instagram_reels',
        aspectRatio: '9:16',
        width: 1080,
        height: 1920,
        fps: 30,
        hookText: 'Watch the light change',
        captionCopy: 'Shot on DJI Mini 4 Pro',
        brandName: 'Pixel Media',
        roughCutPath: path.join(tmpDir, 'harbor-sunset-rough-cut.mp4'),
        fcpxmlPath: path.join(tmpDir, 'harbor-sunset.fcpxml'),
        clipsDir: path.join(tmpDir, 'clips'),
        clips: [
          {
            index: 0,
            sceneId: 'scene-1',
            assetId: 'asset-1',
            sourcePath: '/Volumes/MyMediaDrive/Harbor/DJI_001.MP4',
            clipPath: path.join(tmpDir, 'clips', 'clip_0.mp4'),
            durationSec: 4.5,
            durationFrames: 135,
            audioMode: 'original',
            transition: 'cut',
            captionWords: [{ word: 'Watch', start: 0.1, end: 0.4 }],
          },
        ],
      };

      const manifestPath = await writeExportManifest(tmpDir, manifest);
      assert.equal(manifestPath, path.join(tmpDir, 'edit-plan.json'));
      const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as ExportManifest;
      assert.equal(parsed.title, 'Harbor Sunset');
      assert.equal(parsed.clips[0]?.captionWords?.[0]?.word, 'Watch');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runPostExportCommand throws a clear error on non-zero exit without removing existing export files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pml-exp-hook-'));
    try {
      const manifestPath = path.join(tmpDir, 'edit-plan.json');
      const fcpxmlPath = path.join(tmpDir, 'timeline.fcpxml');
      const roughCutPath = path.join(tmpDir, 'rough-cut.mp4');
      await fs.writeFile(manifestPath, '{"ok":true}', 'utf8');
      await fs.writeFile(fcpxmlPath, '<fcpxml/>', 'utf8');
      await fs.writeFile(roughCutPath, 'fake-mp4', 'utf8');

      await assert.rejects(
        () => runPostExportCommand('node -e "process.exit(2)"', manifestPath, tmpDir),
        /exit code 2|code 2|failed/i,
      );

      // All exported files must remain intact on disk
      await fs.access(manifestPath);
      await fs.access(fcpxmlPath);
      await fs.access(roughCutPath);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolvePostExportOutcome preserves roughCutPath, fcpxmlPath, and manifestPath when postExportCommand fails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pml-exp-outcome-'));
    try {
      const manifestPath = path.join(tmpDir, 'edit-plan.json');
      const fcpxmlPath = path.join(tmpDir, 'timeline.fcpxml');
      const roughCutPath = path.join(tmpDir, 'rough-cut.mp4');
      await fs.writeFile(manifestPath, '{"ok":true}', 'utf8');
      await fs.writeFile(fcpxmlPath, '<fcpxml/>', 'utf8');
      await fs.writeFile(roughCutPath, 'fake-mp4', 'utf8');

      const { finalizePostExport } = await import('./engine.js');
      const outcome = await finalizePostExport({
        postExportCommand: 'node -e "process.exit(3)"',
        exportDir: tmpDir,
        manifestPath,
        roughCutPath,
        outputFcpxmlPath: fcpxmlPath,
        slug: 'harbor',
      });

      assert.equal(outcome.ok, false);
      assert.equal(outcome.exportDir, tmpDir);
      assert.equal(outcome.manifestPath, manifestPath);
      assert.equal(outcome.outputVideoPath, roughCutPath);
      assert.equal(outcome.outputFcpxmlPath, fcpxmlPath);
      assert.match(outcome.error ?? '', /exit code 3/i);
      await fs.access(manifestPath);
      await fs.access(fcpxmlPath);
      await fs.access(roughCutPath);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
