import fs from 'node:fs/promises';
import path from 'node:path';
import { defaultStatePath, expandTilde, type LibraryConfig } from '@pixel-media-library/shared';

export interface ActiveBatchWaveItem {
  key: string;
  assetId: string;
  localPath: string;
  mediaRoot: string;
  relativePath: string;
  projectFolder: string;
  subFolder: string;
  collection: 'business' | 'personal';
  filename: string;
  contentHash: string;
  mediaType: 'video' | 'photo';
  is360: boolean;
  chunkIndex: number;
  chunkOffsetSec: number;
  chunkDurationSec: number;
  totalDurationSec: number | null;
  proxyPath: string;
  uploadedFileName: string;
  uploadedFileUri: string;
  uploadedMimeType: string;
  hasAudio: boolean;
  videoStreams: number;
  capturedAtIso?: string | null;
  gpsLat?: number | null;
  gpsLon?: number | null;
}

export interface ActiveBatchRecord {
  geminiBatchName: string;
  waveId: string;
  waveTempDir: string;
  jsonlFileName: string;
  uploadedFileNames: string[];
  waveItems: ActiveBatchWaveItem[];
  estimatedCostUsd: number;
  submittedAt: string;
}

export interface LocalIndexerState {
  version: 1;
  knownPaths: Record<
    string,
    {
      size: number;
      mtimeMs: number;
      contentHash: string;
      status: string;
      assetId?: string;
    }
  >;
  indexedHashes: Record<string, { assetId: string; localPath: string; otherPaths?: string[] }>;
  activeBatches: ActiveBatchRecord[];
  lastSyncAt?: string;
  /** Files that disappeared, and when that was first seen. */
  missingSince?: Record<string, string>;
  /** How often a description was paid for and brought nothing, by content hash. */
  paidTries?: Record<string, number>;
}

export function resolveStatePath(
  config?: Pick<LibraryConfig, 'statePath'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envPath = env.PIXEL_MEDIA_STATE_PATH?.trim();
  if (envPath) return expandTilde(envPath);
  if (config?.statePath?.trim()) return expandTilde(config.statePath.trim());
  return defaultStatePath();
}

function emptyState(): LocalIndexerState {
  return {
    version: 1,
    knownPaths: {},
    indexedHashes: {},
    activeBatches: [],
  };
}

export async function loadState(stateFilePath?: string): Promise<LocalIndexerState> {
  const target = stateFilePath ?? resolveStatePath();
  try {
    const raw = await fs.readFile(target, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalIndexerState>;
    return {
      version: 1,
      knownPaths: parsed.knownPaths ?? {},
      indexedHashes: parsed.indexedHashes ?? {},
      activeBatches: parsed.activeBatches ?? [],
      lastSyncAt: parsed.lastSyncAt,
      missingSince: parsed.missingSince ?? {},
      paidTries: parsed.paidTries ?? {},
    };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
    throw err;
  }
}

export async function saveState(
  state: LocalIndexerState,
  stateFilePath?: string,
): Promise<void> {
  const target = stateFilePath ?? resolveStatePath();
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmpFile = `${target}.tmp.${process.pid}`;
  await fs.writeFile(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmpFile, target);
}

/** How long a deleted file's analysis is kept, so emptying it from the Trash by mistake costs nothing. */
export const MISSING_HOLD_DAYS = 30;

/** Notes that a file is missing. True only once it has been missing for the whole waiting time. */
export function isGoneForGood(state: LocalIndexerState, filePath: string, now = Date.now()): boolean {
  state.missingSince ??= {};
  const since = state.missingSince[filePath];
  if (!since) {
    state.missingSince[filePath] = new Date(now).toISOString();
    return false;
  }
  return now - Date.parse(since) >= MISSING_HOLD_DAYS * 86_400_000;
}

/** After this many paid tries without a description, a file is only tried again when someone asks for it. */
export const MAX_PAID_TRIES = 3;

export function isGivenUp(state: LocalIndexerState, contentHash: string): boolean {
  return (state.paidTries?.[contentHash] ?? 0) >= MAX_PAID_TRIES;
}

export function countPaidTry(state: LocalIndexerState, contentHashes: Iterable<string>, by: 1 | -1): void {
  state.paidTries ??= {};
  for (const hash of new Set(contentHashes)) {
    state.paidTries[hash] = Math.max(0, (state.paidTries[hash] ?? 0) + by);
  }
}

export function fileIsBack(state: LocalIndexerState, filePath: string): void {
  if (state.missingSince) delete state.missingSince[filePath];
}
