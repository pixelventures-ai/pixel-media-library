import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { World } from './testing.js';

const run = promisify(execFile);
const VIDEOS = ['avi', 'mts', 'm2ts', 'webm', '3gp', 'wmv', 'mpg', 'mpeg'];
const PHOTOS = ['tif', 'tiff', 'gif', 'bmp', 'psd', 'avif', 'jp2', 'heif'];

describe('every kind of photo and video, through the real converters', () => {
  let w: World;
  before(async () => {
    w = await World.create();
    await w.make('source.png', ['-f', 'lavfi', '-i', 'testsrc2=s=1200x600', '-frames:v', '1']);
    for (const [i, kind] of VIDEOS.entries()) {
      const codec = kind === '3gp' ? ['-c:v', 'mpeg4'] : [];
      await w.make(`v.${kind}`, ['-f', 'lavfi', '-i', `testsrc2=s=${320 + i * 16}x240:r=25:d=2`, ...codec]);
    }
    for (const [i, kind] of PHOTOS.entries()) {
      const format = { tif: 'tiff', heif: 'heic' }[kind] ?? kind;
      const to = path.join(w.root, `p.${kind}`);
      await run('sips', ['-s', 'format', format, '--resampleWidth', `${1200 - i * 10}`, path.join(w.root, 'source.png'), '--out', to]);
    }
    await w.make('moving.gif', ['-f', 'lavfi', '-i', 'testsrc=s=100x50:r=5:d=2']);
    await w.write('GOPR0001.GPR', 'a raw file that no tool on this Mac can open');
    // A browser records without knowing how long it will be, so the file does not say either.
    const { stdout } = await run(
      'ffmpeg',
      ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=10:d=40', '-f', 'webm', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 1e9 },
    );
    await fs.writeFile(path.join(w.root, 'browser.webm'), stdout);
    await w.sync();
  });
  after(() => w.close());

  const row = async (filename: string) => {
    const { rows } = await w.db.pg.query<{ media_type: string; width: number; height: number; duration_sec: number }>(
      'SELECT media_type, width, height, duration_sec FROM assets WHERE filename = $1',
      [filename],
    );
    return rows[0]!;
  };

  it('describes what can be converted', async () => {
    const index = await w.index();
    for (const name of [...VIDEOS.map((k) => `v.${k}`), ...PHOTOS.map((k) => `p.${k}`), 'moving.gif', 'browser.webm']) {
      assert.deepEqual(index[name], ['indexed', 1, 0], name);
    }
    for (const kind of VIDEOS) assert.equal((await row(`v.${kind}`)).media_type, 'video', kind);
    assert.equal((await row('moving.gif')).media_type, 'photo');
  });

  it('gives what cannot be converted an entry with the reason', async () => {
    assert.deepEqual((await w.index())['GOPR0001.GPR'], ['failed', 0, 1]);
    assert.equal((await w.find('GOPR0001'))[0], 'GOPR0001.GPR');
  });

  it('notes the size of the whole picture, not of one tile', async () => {
    for (const kind of ['avif', 'heif']) {
      const { width, height } = await row(`p.${kind}`);
      assert.ok(width > 1000 && Math.abs(width / height - 2) < 0.02, `${kind} ${width}x${height}`);
    }
  });

  it('measures a video that does not say how long it is, so all of it is described', async () => {
    assert.ok(Math.abs((await row('browser.webm')).duration_sec - 40) < 0.5);
  });
});
