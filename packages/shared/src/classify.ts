import path from 'node:path';
import type { UnwrapRule } from './config.js';

export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.m4v', '.insv']);
export const PHOTO_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.insp',
  '.arw',
  '.dng',
]);
export const RAW_PHOTO_EXTENSIONS = new Set(['.arw', '.dng']);
export const MEDIA_EXTENSIONS = new Set([...VIDEO_EXTENSIONS, ...PHOTO_EXTENSIONS]);

export const IGNORED_EXTENSIONS = new Set([
  '.lrv',
  '.lrf',
  '.thm',
  '.xml',
  '.srt',
  '.gyro',
  '.gpr',
  '.argb',
  '.bmp',
  '.json',
  '.list',
]);

export const IGNORED_DIR_NAMES = new Set([
  '.Spotlight-V100',
  '.TemporaryItems',
  '.Trashes',
  '.fseventsd',
  'System Volume Information',
  'JianyingPro Presets',
  'LRV',
  'node_modules',
  '.git',
]);

export const IGNORED_DIR_SUFFIXES = [
  '.sparsebundle',
  '.fcpbundle',
  '.photoslibrary',
  '.imovielibrary',
] as const;

export const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

export type MediaType = 'video' | 'photo';
export type CollectionType = 'business' | 'personal';
export type AspectRatioLabel =
  | '16:9'
  | '9:16'
  | '3:2'
  | '2:3'
  | '4:5'
  | '3:4'
  | '4:3'
  | '1:1'
  | '360'
  | 'other';

export function shouldIgnoreDir(
  dirName: string,
  extraIgnoreDirNames?: readonly string[],
): boolean {
  if (!dirName) return true;
  if (dirName.startsWith('.')) return true;
  if (IGNORED_DIR_NAMES.has(dirName)) return true;
  if (extraIgnoreDirNames?.some((n) => n === dirName || n.toLowerCase() === dirName.toLowerCase())) {
    return true;
  }
  const lower = dirName.toLowerCase();
  return IGNORED_DIR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function shouldIgnoreFile(fileName: string): boolean {
  if (!fileName) return true;
  if (fileName.startsWith('._')) return true;
  if (IGNORED_FILE_NAMES.has(fileName)) return true;
  const ext = path.extname(fileName).toLowerCase();
  if (IGNORED_EXTENSIONS.has(ext)) return true;
  return !MEDIA_EXTENSIONS.has(ext);
}

export function getMediaType(filePath: string): MediaType | null {
  const ext = path.extname(filePath).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (PHOTO_EXTENSIONS.has(ext)) return 'photo';
  return null;
}

export function isRawPhoto(filePath: string): boolean {
  return RAW_PHOTO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function is360Extension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.insv' || ext === '.insp';
}

/**
 * Insta360 cameras sometimes emit a paired `_10_` secondary lens file alongside `_00_`.
 * Skip `_10_` ONLY when a sibling `_00_` file exists in the same directory.
 */
export function getInsta360PrimarySiblingName(fileName: string): string | null {
  const match = fileName.match(/^(.+)_10_(\d+\.(?:insv|insp))$/i);
  if (!match) return null;
  return `${match[1]}_00_${match[2]}`;
}

export interface FileClassification {
  relativePath: string;
  projectFolder: string;
  subFolder: string;
  collection: CollectionType;
}

export interface ClassifyPathOptions {
  personalPathSegments?: readonly string[];
  unwrapRules?: readonly UnwrapRule[];
}

export function classifyPath(
  mediaRoot: string,
  filePath: string,
  opts?: ClassifyPathOptions,
): FileClassification {
  const normalizedRoot = path.resolve(mediaRoot);
  const normalizedFile = path.resolve(filePath);
  const rel = path.relative(normalizedRoot, normalizedFile).split(path.sep).join('/');
  const parts = rel.split('/').filter(Boolean);
  const dirParts = parts.slice(0, -1);

  const personalSegments = new Set(
    (opts?.personalPathSegments ?? ['personal']).map((s) => s.toLowerCase()),
  );
  const isPersonal = dirParts.some((p) => personalSegments.has(p.toLowerCase()));

  let projectFolder = parts.length > 1 ? parts[0]! : '<root>';
  let subFolder = parts.length > 2 ? parts.slice(1, -1).join('/') : '';

  if (opts?.unwrapRules?.length) {
    for (const rule of opts.unwrapRules) {
      const prefix = rule.prefixSegments;
      if (
        prefix.length > 0 &&
        parts.length > prefix.length + 1 &&
        prefix.every((seg, i) => parts[i]!.toLowerCase() === seg.toLowerCase())
      ) {
        projectFolder = parts[prefix.length]!;
        const prefixLabel = prefix.join('/');
        const restDirs = parts.slice(prefix.length + 1, -1);
        subFolder = restDirs.length > 0 ? `${prefixLabel}/${restDirs.join('/')}` : prefixLabel;
        break;
      }
    }
  }

  return {
    relativePath: rel,
    projectFolder,
    subFolder,
    collection: isPersonal ? 'personal' : 'business',
  };
}

export function classifyAspectRatio(
  width: number | null | undefined,
  height: number | null | undefined,
  is360: boolean,
): AspectRatioLabel {
  if (is360) return '360';
  if (!width || !height || width <= 0 || height <= 0) return 'other';
  const r = width / height;
  if (Math.abs(r - 16 / 9) < 0.12) return '16:9';
  if (Math.abs(r - 3 / 2) < 0.06) return '3:2';
  if (Math.abs(r - 4 / 3) < 0.07) return '4:3';
  if (Math.abs(r - 1) < 0.06) return '1:1';
  if (Math.abs(r - 4 / 5) < 0.025) return '4:5';
  if (Math.abs(r - 3 / 4) < 0.03) return '3:4';
  if (Math.abs(r - 2 / 3) < 0.04) return '2:3';
  if (Math.abs(r - 9 / 16) < 0.06) return '9:16';
  return 'other';
}

export function parseMediaRoots(
  envValue: string | undefined,
  configRoots?: readonly string[],
): string[] {
  if (envValue?.trim()) {
    return envValue
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [...(configRoots ?? [])].map((s) => s.trim()).filter(Boolean);
}
