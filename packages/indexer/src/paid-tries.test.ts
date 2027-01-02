import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { World } from './testing.js';

let w: World;
let watcher: ChildProcess | null = null;
let log = '';
beforeEach(async () => {
  w = await World.create();
  await w.photo('Oak Street/a.jpg', 'red');
});
afterEach(async () => {
  await stopWatcher();
  await w.close();
});

async function stopWatcher(): Promise<void> {
  if (!watcher) return;
  const closed = new Promise((r) => watcher!.once('close', r));
  watcher.kill();
  await closed;
  watcher = null;
}

async function startWatcher(): Promise<void> {
  log = '';
  watcher = w.start('watch');
  watcher.stdout!.on('data', (d) => (log += d));
  watcher.stderr!.on('data', (d) => (log += d));
  await until('the check at the start', () => log.includes('[watch] Ready'));
}

async function until(what: string, check: () => unknown): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const UNREAD = { 'Oak Street/a.jpg': ['failed', 0, 1] };
const DESCRIBED = { 'Oak Street/a.jpg': ['indexed', 1, 0] };

describe('a description that keeps failing', () => {
  for (const mode of ['batch', 'realtime']) {
    it(`is paid for three times, then only when asked (${mode})`, async () => {
      w.cloud.garbage.add('a.jpg');
      for (let i = 0; i < 3; i++) await w.sync('--mode', mode);
      assert.equal(w.cloud.described.length, 3);

      for (const command of ['sync', 'scan']) {
        const { out } = await w.run(command, '--mode', mode);
        assert.match(out, /1 file\(s\) got no description in 3 paid tries.*--retry-failed/);
        assert.equal(w.cloud.described.length, 3, command);
        assert.deepEqual(await w.index(), UNREAD);
      }
      assert.equal((await w.find('a.jpg'))[0], 'a.jpg');
      assert.match((await w.assets())[0]!.error_message!, /no description came back \(/);
      assert.match((await w.run('status')).out, /Not tried again after 3 paid tries: 1/);

      await w.sync('--mode', mode, '--retry-failed');
      await w.sync('--mode', mode);
      assert.equal(w.cloud.described.length, 4);

      w.cloud.garbage.clear();
      await w.sync('--mode', mode, '--retry-failed');
      assert.deepEqual(await w.index(), DESCRIBED);
      assert.match((await w.run('status')).out, /Not tried again after 3 paid tries: 0/);
    });
  }

  it('keeps its entry when the file moves after the last try', async () => {
    w.cloud.garbage.add('a.jpg');
    for (let i = 0; i < 3; i++) await w.sync();
    const fs = await import('node:fs/promises');
    await fs.mkdir(`${w.root}/Pier`);
    await fs.rename(`${w.root}/Oak Street/a.jpg`, `${w.root}/Pier/b.jpg`);
    await w.sync();
    assert.deepEqual(await w.index(), { 'Pier/b.jpg': ['failed', 0, 1] });
    assert.equal((await w.find('b.jpg'))[0], 'b.jpg');
    assert.equal(w.cloud.described.length, 3);
  });

  it('is not paid for again by a watcher that is started again and again', async () => {
    w.cloud.garbage.add('a.jpg');
    await w.sync();
    for (let i = 0; i < 4; i++) {
      await startWatcher();
      await stopWatcher();
    }
    assert.equal(w.cloud.described.length, 3);
    assert.deepEqual(await w.index(), UNREAD);
  });

  it('is not paid for without end when the watcher takes files again after a failed run', async () => {
    await startWatcher();
    w.cloud.batchFails = true;
    await w.photo('Oak Street/b.jpg', 'blue');
    await until('three tries', () => w.cloud.described.length === 3);
    await new Promise((r) => setTimeout(r, 12_000)); // More than two further rounds of the watcher in this test
    assert.equal(w.cloud.described.length, 3);
    assert.equal((await w.index())['Oak Street/b.jpg']![0], 'failed');
  });
});

describe('a try that costs nothing', () => {
  for (const calls of ['uploads', 'orders'] as const) {
    it(`does not count (${calls} refused)`, async () => {
      w.cloud.refuseCalls = calls;
      for (let i = 0; i < 4; i++) await w.run('sync');
      w.cloud.refuseCalls = null;
      await w.sync();
      assert.deepEqual(await w.index(), DESCRIBED);
      assert.equal(w.cloud.described.length, 1);
    });
  }
});

describe('a description that was paid for', () => {
  it('is not lost when the database fails right after the order', async () => {
    await w.db.pg.exec(`
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON batch_jobs FOR EACH ROW EXECUTE FUNCTION refuse();
    `);
    assert.equal((await w.run('sync')).code, 1);
    await w.db.pg.exec('DROP TRIGGER refuse ON batch_jobs');
    await w.sync();
    assert.deepEqual(await w.index(), DESCRIBED);
    assert.equal(w.cloud.described.length, 1);
  });

  it('does not block every later run when its result is gone', async () => {
    w.cloud.resultsGone = true;
    assert.equal((await w.run('sync')).code, 1);
    assert.deepEqual(await w.index(), UNREAD);
    w.cloud.resultsGone = false;
    await w.sync();
    assert.deepEqual(await w.index(), DESCRIBED);
  });
});
