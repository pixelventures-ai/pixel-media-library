import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { World } from './testing.js';

let w: World;
beforeEach(async () => {
  w = await World.create();
  await w.photo('Oak Street/a.jpg', 'red');
});
afterEach(() => w.close());

/** Everything a preview has to leave as it is: the local notes, the index, and the list of paid orders. */
async function everything() {
  const notes = path.join(w.dir, 'state.json');
  const rows = async (table: string) => (await w.db.pg.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  return {
    notes: await fs.readFile(notes, 'utf8'),
    savedAt: (await fs.stat(notes)).mtimeMs,
    requests: [...w.cloud.requests],
    assets: await rows('assets'),
    scenes: await rows('scenes'),
    batches: await rows('batch_jobs'),
  };
}

/** Orders a description and stops before it is fetched, as when the Mac is switched off at that moment. */
async function leaveBatchOpen(): Promise<void> {
  await w.db.pg.exec(`
    CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
    CREATE TRIGGER refuse BEFORE INSERT ON batch_jobs FOR EACH ROW EXECUTE FUNCTION refuse();
  `);
  assert.equal((await w.run('sync')).code, 1);
  await w.db.pg.exec('DROP TRIGGER refuse ON batch_jobs');
  const { activeBatches } = JSON.parse((await everything()).notes);
  assert.equal(activeBatches.length, 1);
}

const PREVIEWS = [
  ['scan', '--dry-run'],
  ['scan', '--sync-db', '--dry-run'],
  ['sync', '--dry-run'],
  ['sync', '--reconcile-only', '--dry-run'],
];

describe('a preview', () => {
  for (const args of PREVIEWS) {
    it(`leaves an open batch alone (${args.join(' ')})`, async () => {
      await leaveBatchOpen();
      await w.photo('Oak Street/b.jpg', 'blue');
      const before = await everything();

      const { code, out } = await w.run(...args);
      assert.equal(code, 0, out);
      assert.deepEqual(await everything(), before);
      assert.match(out, /Left alone: 1 unfinished batch\(es\) with 1 file\(s\)/);
    });

    it(`writes nothing when there is nothing new (${args.join(' ')})`, async () => {
      await w.sync();
      const before = await everything();
      const { code, out } = await w.run(...args);
      assert.equal(code, 0, out);
      assert.deepEqual(await everything(), before);
      assert.doesNotMatch(out, /Left alone/);
    });
  }

  it('does not count files of an open batch as new, and the next run finishes them', async () => {
    await leaveBatchOpen();
    await w.photo('Oak Street/b.jpg', 'blue');
    const { out } = await w.run('scan', '--dry-run', '--limit', '1');
    assert.match(out, /queued=1/);
    assert.match(out, /\[dry-run\] business .*b\.jpg/);
    assert.doesNotMatch(out, /\[dry-run\] business .*a\.jpg/);

    await w.sync();
    assert.deepEqual(w.cloud.described, ['a.jpg', 'b.jpg']);
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0], 'Oak Street/b.jpg': ['indexed', 1, 0] });
  });

  for (const command of ['recover-batch', 'watch']) {
    it(`is refused by ${command}, which has none`, async () => {
      await w.sync();
      const before = await everything();
      const { rows } = await w.db.pg.query<{ gemini_batch_name: string }>('SELECT gemini_batch_name FROM batch_jobs');
      const child = w.start(command, rows[0]!.gemini_batch_name, '--dry-run');
      const giveUp = setTimeout(() => child.kill(), 20_000);
      const code = await new Promise((r) => child.on('close', r));
      clearTimeout(giveUp);
      assert.equal(code, 1);
      assert.deepEqual(await everything(), before);
    });
  }
});
