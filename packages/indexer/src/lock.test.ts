import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { World } from './testing.js';

/** A command that is still going, with what it has said so far. */
interface Going {
  child: ChildProcess;
  out: string;
  ended: Promise<number | null>;
}

let w: World;
let going: Going[] = [];
beforeEach(async () => {
  w = await World.create();
  await w.photo('Oak Street/a.jpg', 'red');
});
afterEach(async () => {
  for (const run of going) run.child.kill('SIGKILL');
  await Promise.all(going.map((run) => run.ended));
  going = [];
  await w.close();
});

function begin(...args: string[]): Going {
  const child = w.start(...args);
  const run: Going = { child, out: '', ended: new Promise((r) => child.on('close', r)) };
  child.stdout!.on('data', (d) => (run.out += d));
  child.stderr!.on('data', (d) => (run.out += d));
  going.push(run);
  return run;
}

/** Runs a command that has to end by itself soon. One that joins the work of another run would not. */
async function runShort(...args: string[]): Promise<{ code: number | null; out: string }> {
  const run = begin(...args);
  const limit = setTimeout(() => run.child.kill('SIGKILL'), 20_000);
  const code = await run.ended;
  clearTimeout(limit);
  return { code, out: run.out };
}

async function until(what: string, check: () => unknown): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}\n${going.map((r) => r.out).join('\n---\n')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Starts a command and returns once it waits for its batch, which goes on until `stillRunning` is 0. */
async function beginWithBatch(...args: string[]): Promise<Going> {
  w.cloud.stillRunning = 1000;
  const run = begin(...args);
  await until('the batch', () => run.out.includes('state=JOB_STATE_RUNNING'));
  return run;
}

/** The run with the batch keeps asking how far it is, which changes nothing. */
async function allButWaiting() {
  const all = await w.everything();
  return { ...all, requests: all.requests.filter((r) => !r.startsWith('GET /v1beta/batches/')) };
}

const DONE = { 'Oak Street/a.jpg': ['indexed', 1, 0] };
const refusal = (command: string, run: Going) =>
  new RegExp(`Another run is at work on this library: ${command}, since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d \\(process ${run.child.pid}\\)\\.`);

describe('two runs on one library', () => {
  it('do not work at once: the second says who is at work and touches nothing', async () => {
    const first = await beginWithBatch('sync');
    const before = await allButWaiting();
    for (const args of [['sync'], ['scan'], ['recover-batch', 'batches/b3'], ['transcribe-backfill'], ['transcribe-restore', 'x.jsonl']]) {
      const { code, out } = await runShort(...args);
      assert.equal(code, 1, out);
      assert.match(out, refusal('sync', first));
      assert.doesNotMatch(out, /\n\s+at /); // A plain sentence, not a crash
    }
    assert.deepEqual(await allButWaiting(), before);

    w.cloud.stillRunning = 0;
    assert.equal(await first.ended, 0, first.out);
    assert.deepEqual(await w.index(), DONE);
    assert.deepEqual(w.cloud.described, ['a.jpg']);
    await w.sync(); // Free again
  });

  it('do not both start when they come at the same moment', async () => {
    w.cloud.stillRunning = 1000;
    const all = Array.from({ length: 6 }, () => begin('sync'));
    await until('one that is left', () => all.filter((run) => run.child.exitCode === null).length === 1);
    const winner = all.find((run) => run.child.exitCode === null)!;
    await until('its batch', () => winner.out.includes('state=JOB_STATE_RUNNING'));
    for (const run of all) if (run !== winner) assert.match(run.out, refusal('sync', winner));
    assert.deepEqual(w.cloud.described, ['a.jpg']);
  });

  it('never stop a preview, a status or a search', async () => {
    await beginWithBatch('sync');
    const before = await allButWaiting();
    for (const args of [['scan', '--dry-run'], ['sync', '--dry-run'], ['status', '--db']]) {
      const { code, out } = await runShort(...args);
      assert.equal(code, 0, out);
      assert.doesNotMatch(out, /Another run/);
    }
    await w.find('a.jpg');
    assert.deepEqual(await allButWaiting(), before);
  });
});

describe('the lock of a run', () => {
  it('goes to the next run when its own was killed, which finishes the batch without paying again', async () => {
    const first = await beginWithBatch('sync');
    first.child.kill('SIGKILL');
    await first.ended;
    w.cloud.stillRunning = 0;
    await w.sync();
    assert.deepEqual(await w.index(), DONE);
    assert.deepEqual(w.cloud.described, ['a.jpg']);
  });

  it('stays with a run that is alive but does not answer', async () => {
    const first = await beginWithBatch('sync');
    first.child.kill('SIGSTOP');
    const { code, out } = await runShort('sync');
    assert.equal(code, 1, out);
    assert.match(out, refusal('sync', first));
    first.child.kill('SIGCONT');
  });
});

describe('the watcher and a run by hand', () => {
  it('get along: the watcher waits at its start and goes on afterwards', async () => {
    const byHand = await beginWithBatch('sync');
    const before = await allButWaiting();
    const watcher = begin('watch');
    await until('the watcher to wait', () => refusal('sync', byHand).test(watcher.out));
    await w.photo('Oak Street/b.jpg', 'blue'); // Comes while it waits
    await until('the watcher to see the new file', () => watcher.out.includes('Detected new/moved media'));
    await new Promise((r) => setTimeout(r, 5_000));
    assert.deepEqual(await allButWaiting(), before);
    assert.doesNotMatch(watcher.out, /Ready|error/);

    w.cloud.stillRunning = 0;
    assert.equal(await byHand.ended, 0, byHand.out);
    await until('the watcher to take the new file', async () => (await w.index())['Oak Street/b.jpg']?.[0] === 'indexed');
    assert.deepEqual(w.cloud.described, ['a.jpg', 'b.jpg']);
    assert.equal(watcher.out.match(/Another run/g)!.length, 1);
  });

  it('get along: the watcher waits with its new files, and none is paid for twice', async () => {
    await w.sync();
    const watcher = begin('watch');
    await until('the watcher', () => watcher.out.includes('[watch] Ready'));
    await w.photo('Oak Street/b.jpg', 'blue');
    const byHand = await beginWithBatch('sync');
    await until('the watcher to wait', () => refusal('sync', byHand).test(watcher.out));
    w.cloud.stillRunning = 0;
    assert.equal(await byHand.ended, 0, byHand.out);
    await w.photo('Oak Street/c.jpg', 'green');
    await until('the watcher to go on', async () => (await w.index())['Oak Street/c.jpg']?.[0] === 'indexed');
    assert.deepEqual(w.cloud.described, ['a.jpg', 'b.jpg', 'c.jpg']);
    assert.doesNotMatch(watcher.out, /\[watch\] Sync error/);
  });

  it('get along: a run by hand hears that the watcher is at work, and is free to start when it is not', async () => {
    await w.sync();
    const watcher = begin('watch');
    await until('the watcher', () => watcher.out.includes('[watch] Ready'));
    await w.sync();
    w.cloud.stillRunning = 1000;
    await w.photo('Oak Street/b.jpg', 'blue');
    await until('its batch', () => watcher.out.includes('state=JOB_STATE_RUNNING'));
    const { code, out } = await runShort('sync');
    assert.equal(code, 1, out);
    assert.match(out, refusal('watch', watcher));
    w.cloud.stillRunning = 0;
    await until('the file', async () => (await w.index())['Oak Street/b.jpg']?.[0] === 'indexed');
    await until('the end of its work', async () => (await runShort('sync')).code === 0);
    assert.deepEqual(w.cloud.described, ['a.jpg', 'b.jpg']);
  });
});
