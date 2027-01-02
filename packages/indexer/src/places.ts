import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** The configured media root a file is under, if any. */
export function rootOf(filePath: string, roots: string[]): string | null {
  const resolved = path.resolve(filePath);
  for (const root of roots) {
    const rr = path.resolve(root);
    if (resolved.startsWith(rr + path.sep) || resolved === rr) return rr;
  }
  return null;
}

/** False only when there is nothing at this path. Something that may not be opened is still there. */
export async function isThere(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** A file on an unplugged drive is not gone. */
export async function isGone(filePath: string, roots: string[]): Promise<boolean> {
  if (await isThere(filePath)) return false;
  const root = rootOf(filePath, roots);
  return root === null || (await isThere(root));
}

/**
 * Sorts the places of one file, the main one first. Places that are gone are dropped, so the next one becomes
 * the main one. When all are gone the list stays as it was.
 */
export async function arrangePlaces(
  candidates: string[],
  roots: string[],
): Promise<{ main: string; others: string[]; allGone: boolean }> {
  const places = [...new Set(candidates)];
  const left: string[] = [];
  for (const place of places) {
    if (!(await isGone(place, roots))) left.push(place);
  }
  const [main, ...others] = left.length > 0 ? left : places;
  return { main: main!, others, allGone: left.length === 0 };
}

const UNREADABLE = 'unreadable-';

/** True when something else was saved at a path since. A file that just cannot be read right now does not count. */
export function holdsOther(
  knownPaths: Record<string, { contentHash: string }>,
  filePath: string,
  contentHash: string,
): boolean {
  const now = knownPaths[filePath]?.contentHash;
  return now !== undefined && now !== contentHash && !now.startsWith(UNREADABLE);
}

/** Stands in for the content hash of a file whose content cannot be read, or that has none. */
export function unreadableKey(filePath: string): string {
  return `${UNREADABLE}${crypto.createHash('sha256').update(filePath).digest('hex')}`;
}

/** The reason a file could not be read, in one short line for people. */
export function plainReason(err: unknown): string {
  const { code, cmd } = err as NodeJS.ErrnoException & { cmd?: string };
  if (code === 'EACCES' || code === 'EPERM') return 'no permission to open this file';
  if (code === 'EIO') return 'the drive reported a read error';
  if (cmd) return 'the file is damaged, incomplete or not what its name says';
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200).replace(/\.$/, '');
}
