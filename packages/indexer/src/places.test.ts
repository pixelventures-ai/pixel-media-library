import assert from 'node:assert/strict';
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

describe('a file that is in several places', () => {
  const places = async () =>
    (await w.assets()).map((a) => [
      path.relative(w.root, a.local_path),
      a.other_paths.map((p) => path.relative(w.root, p)),
      a.collection,
    ]);

  it('keeps every place, for one description', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    await w.copy(a, 'Website/hero.jpg');
    await w.sync();
    assert.deepEqual(await places(), [['Oak Street/a.jpg', ['Website/hero.jpg'], 'business']]);
    await w.copy(a, 'Backup/a.jpg');
    await w.sync();
    await w.sync();
    const [[main, others]] = (await places()) as [[string, string[], string]];
    assert.equal(main, 'Oak Street/a.jpg');
    assert.deepEqual(others.sort(), ['Backup/a.jpg', 'Website/hero.jpg']);
    assert.deepEqual(w.cloud.described, ['a.jpg']);
  });

  it('makes a copy the main place when the main one disappears, deletes nothing and pays nothing', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    await w.copy(a, 'Website/hero.jpg');
    await w.sync();
    await w.sync();
    await fs.rm(a);
    await w.sync();
    assert.deepEqual(await places(), [['Website/hero.jpg', [], 'business']]);
    assert.deepEqual(await w.index(), { 'Website/hero.jpg': ['indexed', 1, 0] });
    assert.deepEqual(w.cloud.described, ['a.jpg']);
    assert.equal(w.cloud.keyframes.size, 1);
  });

  it('forgets a copy once it is gone, and follows one that moved', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    const b = await w.copy(a, 'Website/hero.jpg');
    await w.sync();
    await fs.rename(b, path.join(w.root, 'Website/front.jpg'));
    await w.sync();
    assert.deepEqual(await places(), [['Oak Street/a.jpg', ['Website/front.jpg'], 'business']]);
    await fs.rm(path.join(w.root, 'Website/front.jpg'));
    await w.sync();
    assert.deepEqual(await places(), [['Oak Street/a.jpg', [], 'business']]);
  });

  it('counts as business as soon as one place is in a business folder', async () => {
    const a = await w.photo('Personal/a.jpg', 'red');
    await w.sync();
    assert.deepEqual(await places(), [['Personal/a.jpg', [], 'personal']]);
    const copy = await w.copy(a, 'Website/hero.jpg');
    await w.sync();
    assert.deepEqual(await places(), [['Personal/a.jpg', ['Website/hero.jpg'], 'business']]);
    await fs.rm(copy);
    await w.sync();
    assert.deepEqual(await places(), [['Personal/a.jpg', [], 'personal']]);
  });

  describe('that is overwritten in place', () => {
    const day = 86_400_000;
    const stateFile = () => path.join(w.dir, 'state.json');
    /** Moves the clock of every file that is waiting to be removed. */
    async function wait(days: number): Promise<void> {
      const state = JSON.parse(await fs.readFile(stateFile(), 'utf8'));
      for (const [key, since] of Object.entries(state.missingSince as Record<string, string>)) {
        state.missingSince[key] = new Date(Date.parse(since) - days * day).toISOString();
      }
      await fs.writeFile(stateFile(), JSON.stringify(state));
    }

    it('keeps the old description for 30 days, like that of a deleted file', async () => {
      await w.photo('Oak Street/a.jpg', 'red');
      const [old] = await (await w.sync(), w.assets());
      await w.photo('Oak Street/a.jpg', 'blue');
      await w.sync();
      assert.equal((await w.assets()).length, 2);
      assert.match(await w.sync(), /Kept the analysis of 1 missing file/);
      await wait(20);
      await w.sync();
      assert.equal((await w.assets()).length, 2);
      await wait(20);
      await w.sync();
      const left = await w.assets();
      assert.equal(left.length, 1);
      assert.notEqual(left[0]!.id, old!.id);
      assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0] });
      assert.equal(w.cloud.keyframes.size, 1);
    });

    it('uses the old description again when the old content comes back, here or elsewhere', async () => {
      const a = await w.photo('Oak Street/a.jpg', 'red');
      const spare = path.join(w.dir, 'spare.jpg');
      await fs.copyFile(a, spare);
      await w.sync();
      await w.photo('Oak Street/a.jpg', 'blue');
      await w.sync();
      await w.sync();
      await w.copy(spare, 'Website/a.jpg');
      await w.sync();
      assert.deepEqual(await places(), [
        ['Oak Street/a.jpg', [], 'business'],
        ['Website/a.jpg', [], 'business'],
      ]);
      await wait(40);
      await w.sync();
      assert.equal((await w.assets()).length, 2);
      assert.equal(w.cloud.described.length, 2);
    });

    it('does not count a file that can no longer be opened as overwritten', async () => {
      const a = await w.photo('Oak Street/a.jpg', 'red');
      await w.sync();
      await fs.utimes(a, new Date(), new Date(Date.now() + day)); // So it is looked at again
      await fs.chmod(a, 0);
      await w.sync();
      assert.doesNotMatch(await w.sync(), /missing file/);
      await fs.chmod(a, 0o644);
      await w.sync();
      assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0] });
      assert.equal(w.cloud.described.length, 1);
    });
  });

  it('keeps the places on a drive that is unplugged', async () => {
    const second = path.join(w.dir, 'second-drive');
    await fs.mkdir(second);
    w.roots.push(second);
    const a = await w.photo('Oak Street/a.jpg', 'red');
    const b = await w.copy(a, path.join(second, 'Backup/a.jpg'));
    await w.sync();
    const before = await places();
    assert.equal(before.length, 1);

    for (const drive of [second, w.root]) {
      await fs.rename(drive, `${drive}-unplugged`);
      await w.run('sync');
      assert.deepEqual(await places(), before, `${path.basename(drive)} unplugged`);
      await fs.rename(`${drive}-unplugged`, drive);
    }
    await fs.access(b);
    assert.deepEqual(w.cloud.described, ['a.jpg']);
  });

  it('does not count a file as missing when its last place is on an unplugged drive', async () => {
    const second = path.join(w.dir, 'second-drive');
    await fs.mkdir(second);
    w.roots.push(second);
    const a = await w.photo('Oak Street/a.jpg', 'red');
    await w.photo('Oak Street/other.jpg', 'blue');
    const b = await w.copy(a, path.join(second, 'Backup/a.jpg'));
    await w.sync();
    await fs.rename(second, `${second}-unplugged`);
    await fs.rm(a);
    const { out } = await w.run('sync');
    assert.doesNotMatch(out, /missing file/);
    assert.equal((await w.assets()).find((x) => x.content_hash && x.filename === 'a.jpg')!.local_path, b);
    const state = JSON.parse(await fs.readFile(path.join(w.dir, 'state.json'), 'utf8'));
    assert.deepEqual(state.missingSince, {});
  });

  it('only says what it would do in a dry run', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    await w.sync();
    await w.copy(a, 'Website/hero.jpg');
    await w.write('Oak Street/broken.mp4', 'not a video');
    const before = await w.assets();
    const out = await w.sync('--dry-run');
    assert.match(out, /Would note another place .*hero\.jpg/);
    assert.match(out, /Would note as unreadable: .*broken\.mp4/);
    assert.deepEqual(await w.assets(), before);
  });

  it('keeps every place of a file that could not be read', async () => {
    const a = await w.write('Oak Street/a.mp4', 'not a video');
    await w.copy(a, 'Website/hero.mp4');
    await w.sync();
    await w.sync();
    assert.deepEqual(await places(), [['Oak Street/a.mp4', ['Website/hero.mp4'], 'business']]);
    assert.deepEqual(await w.find('hero.mp4'), ['a.mp4']);
    assert.deepEqual(await w.find('Website'), ['a.mp4']);
    assert.deepEqual(await w.index(), { 'Oak Street/a.mp4': ['failed', 0, 1] });
  });

  it('lets go of a place whose file now holds something else', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    await w.copy(a, 'Website/hero.jpg');
    await w.sync();
    await w.photo('Website/hero.jpg', 'blue');
    await w.sync();
    assert.deepEqual(await places(), [
      ['Oak Street/a.jpg', [], 'business'],
      ['Website/hero.jpg', [], 'business'],
    ]);
  });
});
