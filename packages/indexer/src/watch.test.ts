import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { World } from './testing.js';

let w: World;
let watcher: ChildProcess | null = null;
let log = '';
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  if (watcher) {
    const closed = new Promise((r) => watcher!.once('close', r));
    watcher.kill();
    await closed;
    watcher = null;
  }
  await w.close();
});

async function until(what: string, check: () => unknown): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function startWatcher(...args: string[]): Promise<void> {
  log = '';
  watcher = w.start('watch', ...args);
  watcher.stdout!.on('data', (d) => (log += d));
  watcher.stderr!.on('data', (d) => (log += d));
  await until('the check at the start', () => log.includes('[watch] Ready'));
}

describe('the watcher', () => {
  it('tries unreadable files again when it starts, and says what is not in the index yet', async () => {
    await w.photo('Oak Street/a.jpg', 'red');
    w.cloud.refuse.add('a.jpg');
    await w.sync();
    w.cloud.refuse.clear();
    await w.photo('Personal/new.jpg', 'blue');

    await startWatcher();
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['indexed', 1, 0] });
    assert.match(log, /Not in the index yet: 1 \(business=0, personal=1\)/);
  });

  it('also tries a long video again of which only a part is described', async () => {
    await w.video('Oak Street/long.mp4', 'red');
    await w.sync();
    await w.db.pg.exec(`UPDATE assets SET status = 'failed', error_message = 'part 2 got no description'`);
    const before = w.cloud.described.length;
    await startWatcher();
    assert.equal(w.cloud.described.length, before + 1);
    assert.deepEqual(await w.index(), { 'Oak Street/long.mp4': ['indexed', 1, 0] });
  });

  it('takes files in personal folders too, and a file that arrives while it is busy', async () => {
    await startWatcher();
    await w.photo('Personal/a.jpg', 'red');
    w.cloud.stillRunning = 1; // Ten seconds, longer than the watcher needs to see the second file
    let second: Promise<string> | null = null;
    w.cloud.onDescribe = () => void (second ??= w.photo('Oak Street/b.jpg', 'blue'));
    await until('both files', async () => Object.values(await w.index()).filter(([s]) => s === 'indexed').length === 2);
    assert.deepEqual((await w.assets()).map((a) => a.collection), ['business', 'personal']);
  });

  it('takes files again after a run that failed', async () => {
    await startWatcher();
    w.cloud.batchFails = true;
    await w.photo('Oak Street/a.jpg', 'red');
    await until('the failure', () => log.includes('[watch] Sync error'));
    assert.deepEqual(await w.index(), { 'Oak Street/a.jpg': ['failed', 0, 1] });
    w.cloud.batchFails = false;
    await until('the second try', async () => (await w.index())['Oak Street/a.jpg']?.[0] === 'indexed');
  });

  it('makes a copy the main place when the main one is deleted', async () => {
    const a = await w.photo('Oak Street/a.jpg', 'red');
    const b = await w.copy(a, 'Website/hero.jpg');
    await w.sync();
    await w.sync();
    await startWatcher();
    await fs.rm(a);
    await until('the copy to be the main place', async () => (await w.assets())[0]!.local_path === b);
    assert.deepEqual((await w.assets())[0]!.other_paths, []);
    assert.doesNotMatch(log, /is gone/);
  });

  it('is installed without a limit', async () => {
    const template = path.resolve(
      import.meta.dirname,
      '../../../scripts/launchd/ai.pixelventures.pixelmedialibrary.watch.plist.template',
    );
    assert.doesNotMatch(await fs.readFile(template, 'utf8'), /--(business-only|projects|path-prefix|limit)/);
  });
});
