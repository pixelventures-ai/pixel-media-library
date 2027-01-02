import fs from 'node:fs';
import path from 'node:path';

const { O_CREAT, O_NONBLOCK, O_RDWR } = fs.constants;
/**
 * Opens a file and locks it in one step. macOS gives the lock back when the process ends, however it ends, and never
 * while it is alive. Node passes the flag on but has no name for it; other systems do not know it.
 */
const O_EXLOCK = 0x20;
export const CAN_LOCK = process.platform === 'darwin';

const WAIT_MS = 2_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Only one run at a time has the lock of a library. `heldBy` says in words which other run has it. */
export type Lock = { release: () => void } | { heldBy: string };

/** The file next to the local notes stays. Only the lock on it counts, so nobody has to clean up after a crash. */
export async function takeLock(statePath: string, command: string): Promise<Lock> {
  if (!CAN_LOCK) return { release: () => {} };
  const file = `${statePath}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let tries = 0; ; tries++) {
    try {
      const fd = fs.openSync(file, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600);
      writeHolder(fd, JSON.stringify({ command, pid: process.pid, since: new Date().toISOString() }));
      return {
        release: () => {
          writeHolder(fd, '');
          fs.closeSync(fd);
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
    }
    // A run writes its name right after it took the lock, so for a moment the file is empty or names the run before.
    const heldBy = readHolder(file);
    if (heldBy || tries === 20) return { heldBy: heldBy ?? 'a run that did not give its name' };
    await pause(50);
  }
}

/** Takes the lock as soon as it is free. `onWait` is called once, when it is not. */
export async function waitForLock(
  statePath: string,
  command: string,
  onWait: (heldBy: string) => void,
): Promise<() => void> {
  for (let told = false; ; told = true) {
    const lock = await takeLock(statePath, command);
    if ('release' in lock) return lock.release;
    if (!told) onWait(lock.heldBy);
    await pause(WAIT_MS);
  }
}

/** The name is only for people. On a full disk the lock holds without it. */
function writeHolder(fd: number, text: string): void {
  try {
    fs.ftruncateSync(fd);
    fs.writeSync(fd, text, 0);
  } catch {
    // See above
  }
}

function readHolder(file: string): string | null {
  try {
    const { command, pid, since } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string | number>;
    if (!isAlive(Number(pid))) return null;
    return `${command}, since ${new Date(since!).toLocaleString('sv-SE').slice(0, 16)} (process ${pid})`;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // Only asks, sends nothing
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // Alive, and somebody else's
  }
}
