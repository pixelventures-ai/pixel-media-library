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
  indexedHashes: Record<string, { assetId: string; localPath: string }>;
  activeBatches: ActiveBatchRecord[];
  lastSyncAt?: string;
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
