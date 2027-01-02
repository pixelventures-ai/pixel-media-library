import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { World } from './testing.js';

// The real command line, run on made-up files in a temp folder. Database, Gemini and R2 are stand-ins on this Mac.

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(() => w.close());

describe('a file that cannot be read', () => {
  it('gets an entry with its name, its folder and the reason, and search finds it', async () => {
    await w.photo('Pier/good.jpg', 'red');
    await w.write('Oak Street/Day 2/IMG_0007.MOV', 'not a video');
    const out = await w.sync();

    const bad = (await w.assets()).find((a) => a.filename === 'IMG_0007.MOV')!;
    assert.equal(bad.status, 'failed');
    assert.ok(bad.error_message);
    const scenes = await w.scenes(bad.id);
    assert.equal(scenes.length, 1);
    assert.equal(scenes[0]!.scene_index, 0);
    assert.equal(scenes[0]!.summary, `Could not be read: ${bad.error_message}. IMG_0007.MOV in Oak Street`);
    assert.deepEqual(
      [scenes[0]!.text_embedding, scenes[0]!.visual_embedding, scenes[0]!.keyframe_r2_key, scenes[0]!.is_usable],
      [null, null, '', false],
    );
    for (const query of ['IMG_0007.MOV', 'IMG_0007', 'Oak Street', 'Day 2']) {
      assert.equal((await w.find(query))[0], 'IMG_0007.MOV', query);
    }
    assert.match(out, /1 file\(s\) could not be read/);
  });

  it('is tried again on every run, and its entry is replaced once it works', async () => {
    const file = await w.write('Oak Street/clip.mp4', 'half a copy');
    await w.sync();
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/clip.mp4': ['failed', 0, 1] });
    assert.deepEqual(w.cloud.described, []);

    await w.video('Oak Street/clip.mp4', 'blue');
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/clip.mp4': ['indexed', 1, 0] });
    assert.deepEqual((await w.assets())[0]!.local_path, file);
    assert.deepEqual(w.cloud.described, ['clip.mp4']);
  });

  it('covers a video without a picture track, and one that an older version skipped without an entry', async () => {
    await w.make('Oak Street/sound.mp4', ['-f', 'lavfi', '-i', 'anullsrc=d=1']);
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/sound.mp4': ['failed', 0, 1] });

    // What older versions left behind: no scene, and a local note that the file is done.
    await w.db.pg.exec(`DELETE FROM scenes; UPDATE assets SET status = 'skipped_unusable'`);
    const [old] = await w.assets();
    const stateFile = path.join(w.dir, 'state.json');
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    state.knownPaths[old!.local_path].status = 'skipped_unusable';
    state.indexedHashes[old!.content_hash] = { assetId: old!.id, localPath: old!.local_path };
    await fs.writeFile(stateFile, JSON.stringify(state));
    assert.equal((await w.run('scan')).code, 0);
    assert.deepEqual(await w.index(), { 'Oak Street/sound.mp4': ['failed', 0, 1] });
  });

  it('covers a picture that cannot be opened', async () => {
    await w.write('Oak Street/torn.jpg', 'not a picture');
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/torn.jpg': ['failed', 0, 1] });
  });

  it('gives empty files an entry each, although their content is the same', async () => {
    await w.write('Oak Street/a.jpg', '');
    await w.write('Pier/b.mp4', '');
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['failed', 0, 1], 'Pier/b.mp4': ['failed', 0, 1] });
    await w.photo('Oak Street/a.jpg', 'red');
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0], 'Pier/b.mp4': ['failed', 0, 1] });
  });

  it('covers a file that may not be opened, without stopping the run', async () => {
    const locked = await w.photo('Oak Street/locked.jpg', 'red');
    await w.photo('Pier/good.jpg', 'blue');
    await fs.chmod(locked, 0);
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/locked.jpg': ['failed', 0, 1], 'Pier/good.jpg': ['indexed', 1, 0] });
    assert.match((await w.assets())[0]!.error_message!, /permission/);

    await fs.chmod(locked, 0o644);
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/locked.jpg': ['indexed', 1, 0], 'Pier/good.jpg': ['indexed', 1, 0] });
  });

  for (const mode of ['batch', 'realtime']) {
    it(`covers a file that got no description (${mode}), and the others go on`, async () => {
      await w.photo('Oak Street/a-refused.jpg', 'red');
      await w.photo('Oak Street/b-good.jpg', 'blue');
      w.cloud.refuse.add('a-refused.jpg');
      await w.sync('--mode', mode);
      assert.deepEqual(await w.index(), {
        'Oak Street/a-refused.jpg': ['failed', 0, 1],
        'Oak Street/b-good.jpg': ['indexed', 1, 0],
      });
      assert.equal((await w.find('a-refused'))[0], 'a-refused.jpg');
      const before = (await w.assets())[0]!.id;

      w.cloud.refuse.clear();
      await w.sync('--mode', mode);
      assert.deepEqual(await w.index(), {
        'Oak Street/a-refused.jpg': ['indexed', 1, 0],
        'Oak Street/b-good.jpg': ['indexed', 1, 0],
      });
      assert.equal((await w.assets())[0]!.id, before);
      assert.equal((await w.assets())[0]!.error_message, null);
      assert.deepEqual(w.cloud.described, ['a-refused.jpg', 'b-good.jpg', 'a-refused.jpg']);
    });
  }

  it('covers every file of a batch that failed as a whole', async () => {
    await w.photo('Oak Street/a.jpg', 'red');
    await w.photo('Oak Street/b.jpg', 'blue');
    w.cloud.batchFails = true;
    assert.equal((await w.run('sync')).code, 1);
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['failed', 0, 1], 'Oak Street/b.jpg': ['failed', 0, 1] });
    w.cloud.batchFails = false;
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0], 'Oak Street/b.jpg': ['indexed', 1, 0] });
  });
});

describe('a run that stops early', () => {
  it('keeps the old entry of a file until the new one is written', async () => {
    await w.write('Oak Street/clip.mp4', 'half a copy');
    await w.sync();
    await w.video('Oak Street/clip.mp4', 'blue');
    await w.sync('--reconcile-only');
    assert.equal((await w.run('sync', '--max-estimated-usd', '0')).code, 1);
    assert.deepEqual(await w.index(), { 'Oak Street/clip.mp4': ['failed', 0, 1] });
  });

  it('notes nothing about files on a drive that was unplugged on the way', async () => {
    await w.photo('Oak Street/a.jpg', 'red');
    w.cloud.onDescribe = () => fsSync.renameSync(w.root, `${w.root}-unplugged`);
    const { code, out } = await w.run('sync');
    assert.equal(code, 1, out);
    assert.match(out, /no longer there/);
    assert.equal((await w.assets())[0]!.status, 'proxied');

    // The finished description waits in the batch and is used next time, without paying again.
    w.cloud.onDescribe = () => {};
    await fs.rename(`${w.root}-unplugged`, w.root);
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0] });
    assert.deepEqual(w.cloud.described, ['a.jpg']);
  });

  it('can be finished with recover-batch, which notes the files without a description', async () => {
    await w.photo('Oak Street/a.jpg', 'red');
    await w.photo('Oak Street/b.jpg', 'blue');
    w.cloud.refuse.add('b.jpg');
    w.cloud.onDescribe = () => void (fsSync.existsSync(w.root) && fsSync.renameSync(w.root, `${w.root}-unplugged`));
    const { out } = await w.run('sync');
    await fs.rename(`${w.root}-unplugged`, w.root);
    const batch = /Submitted (batches\/\w+)/.exec(out)![1]!;
    assert.equal((await w.run('recover-batch', batch)).code, 0);
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0], 'Oak Street/b.jpg': ['failed', 0, 1] });
  });

  it('goes on with the other files when one of a batch was deleted on the way', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    await w.photo('Oak Street/b.jpg', 'blue');
    w.cloud.onDescribe = () => fsSync.rmSync(a, { force: true });
    await w.sync();
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['failed', 0, 1], 'Oak Street/b.jpg': ['indexed', 1, 0] });
  });
});
