import { lstatSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getInsta360PrimarySiblingName,
  getMediaType,
  isCameraPreview,
  previewOriginalStems,
  shouldIgnoreDir,
  shouldIgnoreFile,
  type MediaType,
} from '@pixel-media-library/shared';
import { isThere, rootOf } from './places.js';

export interface DiscoveredFile {
  filePath: string;
  mediaRoot: string;
  size: number;
  mtimeMs: number;
  /** Set when not even size and date could be read. */
  error?: unknown;
}

export interface DiscoveryResult {
  files: DiscoveredFile[];
  mountedRoots: Set<string>;
  rootFileCounts: Map<string, number>;
  /** Folders and media roots that could not be opened. */
  unopened: string[];
  /** What is on the drive but is not taken, by kind. */
  notMedia: Map<string, number>;
  /** Photos and videos in the folders that the person's own `ignoreDirNames` leaves out, by folder name. */
  ignored: Map<string, Record<MediaType, number>>;
}

const PHOTO_LIBRARY = /\.(photoslibrary|photolibrary|aplibrary|migratedphotolibrary|migratedaplibrary)$/i;
const FILM_LIBRARY = /\.(fcpbundle|fcpcache|imovielibrary)$/i;
const MADE_BY_FILM_LIBRARY = new Set(['Render Files', 'Transcoded Media', 'Analysis Files']);
const DATED_NAME = /\d{8}_?\d{6}/;

/**
 * The rules for which photos and videos are originals. The scan and the watcher both ask here, and the Mac app
 * has the same rules in `MediaWalk.swift`. Keeps what it has read, so a new one is needed for every run.
 */
export class MediaRules {
  private folders = new Map<string, string[]>();
  /** Folders that are there but could not be opened. The walk reports them. */
  private closed: string[] = [];
  private libraries = new Map<string, Set<string>>();
  /** Names with a date and time in them, with their kind. Read once, and only when a preview asks. */
  private dated: Set<string> | null = null;

  constructor(private roots: string[]) {}

  /** Why a photo or video is not taken, or null when it is. */
  whyLeftOut(filePath: string): string | null {
    const dir = path.dirname(filePath);
    const name = path.basename(filePath);
    const madeBy = this.libraryCopy(filePath);
    if (madeBy) return `copy made by ${madeBy}`;
    const primary = getInsta360PrimarySiblingName(name);
    if (primary && this.list(dir).includes(primary)) return 'second lens of a 360 recording (_10_)';
    if (this.isPreviewOfOriginal(dir, name)) return 'small preview next to its original';
    if (isCameraPreview(name) && this.hasOriginalElsewhere(name)) return 'small preview of an original elsewhere on the drive';
    return null;
  }

  private list(dir: string): string[] {
    let names = this.folders.get(dir);
    if (!names) {
      try {
        names = readdirSync(dir);
      } catch (err) {
        names = [];
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.closed.push(dir);
      }
      this.folders.set(dir, names);
    }
    return names;
  }

  /** Cameras save small previews next to the original, or in a folder `LRV` beside it. */
  private isPreviewOfOriginal(dir: string, name: string): boolean {
    const isInPreviewFolder = path.basename(dir).toUpperCase() === 'LRV';
    const isPreview = isCameraPreview(name);
    if (!isPreview && !isInPreviewFolder) return false;
    const stems = previewOriginalStems(name);
    const isOriginal = (other: string) =>
      !shouldIgnoreFile(other) &&
      !isCameraPreview(other) &&
      stems.includes(path.parse(other).name.toLowerCase()) &&
      // A photo is not the original of a video
      (getMediaType(name) === 'photo' || getMediaType(other) === 'video');
    if (isPreview && this.list(dir).some(isOriginal)) return true;
    if (isInPreviewFolder && this.list(path.dirname(dir)).some(isOriginal)) return true;
    // Without the original, the small video says more than the small picture of it.
    return (
      isPreview &&
      getMediaType(name) === 'photo' &&
      this.list(dir).some(
        (other) =>
          isCameraPreview(other) &&
          getMediaType(other) === 'video' &&
          previewOriginalStems(other).includes(path.parse(name).name.toLowerCase()),
      )
    );
  }

  /** A name with the date and time in it means the same recording wherever it is. Others, like `DJI_0001`, come back. */
  private hasOriginalElsewhere(name: string): boolean {
    if (!DATED_NAME.test(name)) return false;
    this.dated ??= new Set(this.roots.flatMap(datedOriginals));
    const kinds: MediaType[] = getMediaType(name) === 'photo' ? ['photo', 'video'] : ['video'];
    return previewOriginalStems(name).some((stem) => kinds.some((kind) => this.dated!.has(`${kind} ${stem}`)));
  }

  private libraryCopy(filePath: string): string | null {
    const root = rootOf(filePath, this.roots);
    if (!root) return null;
    // The media folder may be the library itself, so its own name counts too.
    const folders = [path.basename(root), ...foldersBetween(root, filePath)];
    const at = folders.map((name) => PHOTO_LIBRARY.test(name) || FILM_LIBRARY.test(name)).lastIndexOf(true);
    if (at < 0) return null;
    const inside = folders.slice(at + 1);
    if (FILM_LIBRARY.test(folders[at]!)) {
      const kind = inside.find((name) => name === 'Original Media' || MADE_BY_FILM_LIBRARY.has(name));
      return kind && kind !== 'Original Media' ? 'Final Cut or iMovie' : null;
    }
    // Photos that came with Messages or that others shared are in small libraries of their own inside.
    const names = inside.map((name) => name.toLowerCase());
    const depth = names[0] === 'scopes' || names[1] === 'cloudsharing' ? 2 : 0;
    const [top, next] = names.slice(depth);
    if (top === 'originals' || top === 'masters' || (top === 'data' && names[1] === 'cloudsharing')) return null;
    if (top === 'resources' && next === 'derivatives') {
      const library = path.join(path.dirname(root), ...folders.slice(0, at + 1 + depth));
      if (this.onlyVersions(library).has(filePath)) return null;
    }
    return 'Photos';
  }

  /** For each photo whose original is not on the Mac, the largest version that is. */
  private onlyVersions(library: string): Set<string> {
    let versions = this.libraries.get(library);
    if (versions) return versions;
    const files = (folder: string): string[] =>
      this.list(path.join(library, folder)).flatMap((name) => {
        const inner = path.join(folder, name);
        return path.extname(name) ? [inner] : files(inner);
      });
    // Photos names every file after the photo it belongs to: `<photo>.heic`, `<photo>_1_105_c.jpeg`.
    const photoOf = (file: string) => path.basename(file).split(/[_.]/)[0]!.toUpperCase();
    const originalFolder = path.basename(library) === 'cloudsharing' ? 'data' : 'originals';
    const top = this.list(library).map((name) => name.toLowerCase());
    const largest = new Map<string, { file: string; size: number }>();
    // Older libraries name originals freely, so nothing tells which of them a small version belongs to.
    if (top.includes('originals') || !top.includes('masters')) {
      const originals = new Set(files(originalFolder).map(photoOf));
      // An original that cannot be seen may still be there.
      const isSure = !this.closed.some((dir) => dir.startsWith(path.join(library, originalFolder)));
      for (const file of isSure ? files(path.join('resources', 'derivatives')) : []) {
        if (shouldIgnoreFile(path.basename(file)) || originals.has(photoOf(file))) continue;
        const size = statSync(path.join(library, file), { throwIfNoEntry: false })?.size ?? 0;
        const best = largest.get(photoOf(file));
        if (!best || size > best.size) largest.set(photoOf(file), { file, size });
      }
    }
    versions = new Set([...largest.values()].map((v) => path.join(library, v.file)));
    this.libraries.set(library, versions);
    return versions;
  }
}

function datedOriginals(folder: string): string[] {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return []; // The walk reports a folder that cannot be opened
  }
  return entries.flatMap((entry) => {
    if (entry.isDirectory()) return shouldIgnoreDir(entry.name) ? [] : datedOriginals(path.join(folder, entry.name));
    if (!entry.isFile() || !DATED_NAME.test(entry.name) || shouldIgnoreFile(entry.name) || isCameraPreview(entry.name)) return [];
    return [`${getMediaType(entry.name)} ${path.parse(entry.name).name.toLowerCase()}`];
  });
}

function foldersBetween(root: string, filePath: string): string[] {
  return path.relative(root, path.dirname(filePath)).split(path.sep).filter(Boolean);
}

/** Of these files, the ones a scan would take. */
export function takenByScan(files: string[], roots: string[], ignoreDirNames: string[]): string[] {
  const rules = new MediaRules(roots);
  return files.filter((file) => {
    const root = rootOf(file, roots);
    return (
      !(root && foldersBetween(root, file).some((name) => shouldIgnoreDir(name, ignoreDirNames))) &&
      !shouldIgnoreFile(path.basename(file)) &&
      !lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() &&
      rules.whyLeftOut(file) === null
    );
  });
}

/** Null when there is no such file. */
export async function statMediaFile(filePath: string, mediaRoot: string): Promise<DiscoveredFile | null> {
  try {
    const st = await fs.stat(filePath);
    return { filePath, mediaRoot, size: st.size, mtimeMs: st.mtimeMs };
  } catch (error) {
    if (!(await isThere(filePath))) return null;
    return { filePath, mediaRoot, size: 0, mtimeMs: 0, error };
  }
}

/** Every photo and video under the media roots, and a count of everything that is not taken. */
export async function discoverMediaFiles(roots: string[], ignoreDirNames: string[]): Promise<DiscoveryResult> {
  const files: DiscoveredFile[] = [];
  const mountedRoots = new Set<string>();
  const rootFileCounts = new Map<string, number>();
  const unopened: string[] = [];
  const notMedia = new Map<string, number>();
  const ignored: DiscoveryResult['ignored'] = new Map();
  const count = (kind: string) => notMedia.set(kind, (notMedia.get(kind) ?? 0) + 1);

  for (const rawRoot of roots) {
    const root = path.resolve(rawRoot);
    try {
      await fs.access(root);
    } catch {
      console.warn(`[warn] Media root unavailable (unmounted?): ${root}`);
      unopened.push(root);
      continue;
    }
    mountedRoots.add(root);
    rootFileCounts.set(root, 0);
    const rules = new MediaRules([root]);

    /** `ignoredBy` is the folder of the person's own list that this one is in. Its files are only counted. */
    const walk = async (dir: string, ignoredBy: string | null) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        console.warn(`[warn] Cannot read dir ${dir}: ${String(err)}`);
        if (ignoredBy) count('folder that could not be opened, in an ignored one');
        else unopened.push(dir);
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (shouldIgnoreDir(entry.name)) {
            if (!ignoredBy) count(`folder "${entry.name}"`);
          } else {
            const isOwn = shouldIgnoreDir(entry.name, ignoreDirNames);
            await walk(full, ignoredBy ?? (isOwn ? entry.name : null));
          }
        } else if (entry.isFile()) {
          const isMedia = !shouldIgnoreFile(entry.name);
          const reason = isMedia ? rules.whyLeftOut(full) : null;
          if (ignoredBy) {
            if (!isMedia || reason) continue;
            const inFolder = ignored.get(ignoredBy) ?? { photo: 0, video: 0 };
            inFolder[getMediaType(entry.name)!]++;
            ignored.set(ignoredBy, inFolder);
          } else if (!isMedia) {
            const ext = path.extname(entry.name).toLowerCase();
            count(entry.name.startsWith('._') ? '._ (written by macOS)' : ext || `"${entry.name}"`);
          } else if (reason) {
            count(reason);
          } else {
            const found = await statMediaFile(full, root);
            if (!found) continue; // Removed since the folder was listed
            files.push(found);
            rootFileCounts.set(root, (rootFileCounts.get(root) ?? 0) + 1);
          }
        } else if (entry.isSymbolicLink() && !ignoredBy) {
          count('link (not followed)');
        }
      }
    };
    await walk(root, null);
  }

  return { files, mountedRoots, rootFileCounts, unopened, notMedia, ignored };
}
