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

describe('nothing is left out without saying so', () => {
  beforeEach(async () => {
    await w.photo('Oak Street/a.jpg', 'red');
    await w.photo('Pier/b.jpg', 'blue');
    await w.photo('Personal/c.jpg', 'green');
  });

  for (const [flags, notTaken] of [
    [['--business-only'], 1],
    [['--projects', 'pier'], 2],
    [['--path-prefix', 'Oak Street'], 2],
    [['--limit', '1'], 2],
    [['--reconcile-only'], 3],
  ] as const) {
    it(`a run with ${flags[0]} ends with the number of files it did not take`, async () => {
      const out = await w.sync(...flags);
      assert.match(out.trim().split('\n').pop()!, new RegExp(`${flags[0]}.*: ${notTaken} file.*${notTaken} of them`));
      assert.equal((await w.assets()).length, 3 - notTaken);
    });
  }

  it('status counts the files that are not in the index yet, business and personal', async () => {
    for (const flags of [[], ['--db']]) {
      assert.match((await w.run('status', ...flags)).out, /Not in the index yet: 3 \(business=2, personal=1\)/);
    }
    await w.sync('--business-only');
    await w.copy(path.join(w.root, 'Pier/b.jpg'), 'Website/b.jpg');
    for (const flags of [[], ['--db']]) {
      assert.match((await w.run('status', ...flags)).out, /Not in the index yet: 2 \(business=1, personal=1\)/);
    }
    await w.sync();
    for (const flags of [[], ['--db']]) {
      assert.match((await w.run('status', ...flags)).out, /Not in the index yet: 0 \(business=0, personal=0\)/);
    }
  });

  it('says nothing about files it did not take when it never got to look', async () => {
    await w.db.pg.exec('DROP TABLE assets CASCADE');
    const { code, out } = await w.run('sync', '--business-only');
    assert.equal(code, 1);
    assert.doesNotMatch(out, /Limited run/);
  });

  it('a sync looks again at files that the local notes call done but the index does not have', async () => {
    await w.sync();
    await w.db.pg.exec('TRUNCATE assets CASCADE');
    assert.match((await w.run('status', '--db')).out, /Not in the index yet: 3/);
    await w.sync();
    assert.equal((await w.assets()).length, 3);
  });

  it('a folder that cannot be opened is named at the end, the command fails, and its files are kept', async () => {
    await w.sync();
    const folder = path.join(w.root, 'Pier');
    await fs.chmod(folder, 0);
    try {
      for (const command of ['sync', 'status']) {
        const { code, out } = await w.run(command);
        assert.equal(code, 1, out);
        assert.ok(out.trim().split('\n').slice(-2).join('\n').includes(folder), out);
      }
      const state = JSON.parse(await fs.readFile(path.join(w.dir, 'state.json'), 'utf8'));
      assert.deepEqual(state.missingSince, {});
    } finally {
      await fs.chmod(folder, 0o755);
    }
    assert.equal((await w.assets()).length, 3);
  });

  it('a file whose failure could not even be noted is named at the end, and the command fails', async () => {
    await w.db.pg.exec(`
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON assets FOR EACH ROW WHEN (NEW.filename = 'b.jpg') EXECUTE FUNCTION refuse();
    `);
    const { code, out } = await w.run('sync');
    assert.equal(code, 1, out);
    assert.ok(out.trim().split('\n').pop()!.endsWith('Pier/b.jpg'), out);
    assert.equal((await w.assets()).length, 2);
  });

  it('says which kinds of files and folders it does not index', async () => {
    await w.write('Pier/notes.pdf', 'x');
    await w.write('Pier/.git/b.jpg', 'x');
    await w.write('Pier/Scratch/d.jpg', 'x');
    await w.write('Pier/Scratch/e.mp4', 'x');
    await fs.writeFile(path.join(w.dir, 'config.json'), JSON.stringify({ ignoreDirNames: ['Scratch'] }));
    await fs.symlink(path.join(w.root, 'Pier/b.jpg'), path.join(w.root, 'Pier/link.jpg'));
    for (const out of [await w.sync(), (await w.run('status')).out]) {
      assert.match(out, /Not indexed by this tool: .*1 \.pdf/);
      assert.match(out, /1 folder "\.git"/);
      assert.match(out, /1 link/);
      assert.match(out, /Left out by your ignoreDirNames: 1 photo\(s\), 1 video\(s\) in "Scratch"/);
    }
  });
});
