import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import chokidar from 'chokidar';
import { eq, inArray, sql } from 'drizzle-orm';
import { JobState } from '@google/genai';
import { assets, batchJobs, getDb, scenes } from '@pixel-media-library/db';
import {
  buildSceneEmbeddingText,
  calculateActualCostUsd,
  classifyPath,
  estimateIndexCostUsd,
  GEMINI_ANALYSIS_MODEL,
  GEMINI_EMBEDDING_MODEL,
  getInsta360PrimarySiblingName,
  getMediaType,
  MAX_WAVE_PROXY_GB,
  loadLibraryConfig,
  loadProfileMarkdown,
  parseMediaRoots,
  type LibraryConfig,
  shouldIgnoreDir,
  shouldIgnoreFile,
  VIDEO_CHUNK_MAX_SEC,
  type TranscriptWord,
} from '@pixel-media-library/shared';
import { computeContentHash } from './fingerprint.js';
import { probeMediaFile, type MediaProbeResult } from './probe.js';
import {
  createPhotoProxy,
  createVideoProxy,
  createWaveTempDir,
  extractKeyframeJpeg,
  removeWaveTempDir,
} from './preprocess.js';
import {
  analyzeRealtime,
  buildEditorialPrompt,
  deleteGeminiFiles,
  downloadAndParseBatchResults,
  embedKeyframeImage,
  embedSceneText,
  getGeminiBatchStatus,
  isTerminalBatchState,
  submitGeminiBatch,
  uploadProxyToGemini,
  type BatchRequestEntry,
} from './gemini.js';
import { deleteKeyframes, uploadKeyframe } from './r2.js';
import {
  appendTranscriptBackup,
  assertFreeDisk,
  forEachLimited,
  planSceneTranscript,
  readCachedTranscript,
  readTranscriptBackup,
  writeCachedTranscript,
} from './retranscribe.js';
import {
  isSpeechFilterAvailable,
  isWhisperAvailable,
  sliceWordsForWindow,
  transcribeVideoWithWhisper,
  whisperModelLabel,
} from './whisper.js';
import {
  fileIsBack,
  isGoneForGood,
  loadState as rawLoadState,
  MISSING_HOLD_DAYS,
  resolveStatePath,
  saveState as rawSaveState,
  type ActiveBatchRecord,
  type ActiveBatchWaveItem,
  type LocalIndexerState,
} from './state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env.local') });

const REPO_ROOT = path.resolve(__dirname, "../../..");
let activeConfig: LibraryConfig = {
  mediaRoots: [],
  ignoreDirNames: [],
  personalPathSegments: ["personal"],
  unwrapRules: [],
  brandName: "Pixel Media",
  statePath: resolveStatePath(),
  profilePath: "profile.md",
};
let activeProfileMarkdown = "";

function classifyConfiguredPath(mediaRoot: string, filePath: string) {
  return classifyPath(mediaRoot, filePath, {
    personalPathSegments: activeConfig.personalPathSegments,
    unwrapRules: activeConfig.unwrapRules,
  });
}

function shouldIgnoreConfiguredDir(dirName: string): boolean {
  return shouldIgnoreDir(dirName, activeConfig.ignoreDirNames);
}

function loadState() {
  return rawLoadState(resolveStatePath(activeConfig));
}

function saveState(state: LocalIndexerState) {
  return rawSaveState(state, resolveStatePath(activeConfig));
}


interface ParsedArgs {
  command: string;
  roots: string[];
  files: string[];
  projects: string[];
  pathPrefix: string | null;
  limit: number | null;
  maxEstimatedUsd: number;
  waveMaxGb: number;
  waveMaxItems: number;
  mode: 'batch' | 'realtime';
  dryRun: boolean;
  syncDb: boolean;
  includePersonal: boolean;
  checkDb: boolean;
  useWhisper: boolean;
  reconcileOnly: boolean;
  allowMassDelete: boolean;
  redo: boolean;
  minFreeGb: number;
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] || 'status';
  const args: ParsedArgs = {
    command,
    roots: parseMediaRoots(process.env.MEDIA_ROOTS, activeConfig.mediaRoots),
    files: [],
    projects: [],
    pathPrefix: null,
    limit: null,
    maxEstimatedUsd: 1.0,
    waveMaxGb: 2,
    waveMaxItems: 50,
    mode: 'batch',
    dryRun: false,
    syncDb: command === 'sync',
    includePersonal: true,
    checkDb: false,
    useWhisper: true,
    reconcileOnly: false,
    allowMassDelete: false,
    redo: false,
    minFreeGb: 50,
  };

  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i]!;
    const next = argv[i + 1];
    if (flag === '--roots' && next) {
      args.roots = next.split(',').map((s) => s.trim()).filter(Boolean);
      i++;
    } else if (flag === '--files' && next) {
      args.files = next.split(',').map((s) => s.trim()).filter(Boolean);
      i++;
    } else if (flag === '--projects' && next) {
      args.projects = next.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      i++;
    } else if (flag === '--path-prefix' && next) {
      args.pathPrefix = next.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
      i++;
    } else if (flag === '--limit' && next) {
      args.limit = Number(next);
      i++;
    } else if (flag === '--max-estimated-usd' && next) {
      args.maxEstimatedUsd = Number(next);
      i++;
    } else if (flag === '--wave-max-gb' && next) {
      args.waveMaxGb = Math.min(MAX_WAVE_PROXY_GB, Math.max(0.25, Number(next)));
      i++;
    } else if (flag === '--wave-max-items' && next) {
      args.waveMaxItems = Math.max(1, Math.round(Number(next)));
      i++;
    } else if (flag === '--mode' && (next === 'batch' || next === 'realtime')) {
      args.mode = next;
      i++;
    } else if (flag === '--dry-run') {
      args.dryRun = true;
    } else if (flag === '--sync-db') {
      args.syncDb = true;
    } else if (flag === '--business-only') {
      args.includePersonal = false;
    } else if (flag === '--db') {
      args.checkDb = true;
    } else if (flag === '--no-whisper') {
      args.useWhisper = false;
    } else if (flag === '--reconcile-only') {
      args.reconcileOnly = true;
    } else if (flag === '--allow-mass-delete') {
      args.allowMassDelete = true;
    } else if (flag === '--redo') {
      args.redo = true;
    } else if (flag === '--min-free-gb' && next) {
      args.minFreeGb = Number(next);
      i++;
    }
  }
  return args;
}

interface DiscoveredFile {
  filePath: string;
  mediaRoot: string;
  size: number;
  mtimeMs: number;
}

interface DiscoveryResult {
  files: DiscoveredFile[];
  mountedRoots: Set<string>;
  rootFileCounts: Map<string, number>;
}

async function discoverMediaFiles(roots: string[]): Promise<DiscoveryResult> {
  const results: DiscoveredFile[] = [];
  const mountedRoots = new Set<string>();
  const rootFileCounts = new Map<string, number>();

  for (const rawRoot of roots) {
    const root = path.resolve(rawRoot);
    try {
      await fs.access(root);
    } catch {
      console.warn(`[warn] Media root unavailable (unmounted?): ${root}`);
      continue;
    }
    mountedRoots.add(root);
    rootFileCounts.set(root, 0);

    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        console.warn(`[warn] Cannot read dir ${dir}: ${String(err)}`);
        return;
      }

      const fileNameSet = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));

      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (shouldIgnoreConfiguredDir(entry.name)) continue;
          await walk(path.join(dir, entry.name));
        } else if (entry.isFile()) {
          if (shouldIgnoreFile(entry.name)) continue;
          // Insta360 paired-lens dedup: skip _10_ ONLY when _00_ sibling exists
          const primarySibling = getInsta360PrimarySiblingName(entry.name);
          if (primarySibling && fileNameSet.has(primarySibling)) continue;
          const full = path.join(dir, entry.name);
          try {
            const st = await fs.stat(full);
            results.push({ filePath: full, mediaRoot: root, size: st.size, mtimeMs: st.mtimeMs });
            rootFileCounts.set(root, (rootFileCounts.get(root) ?? 0) + 1);
          } catch {
            // Skip unreadable entry
          }
        }
      }
    };

    await walk(root);
  }

  return { files: results, mountedRoots, rootFileCounts };
}

function findMatchingRoot(filePath: string, roots: string[]): string {
  const resolved = path.resolve(filePath);
  for (const root of roots) {
    const rr = path.resolve(root);
    if (resolved.startsWith(rr + path.sep) || resolved === rr) return rr;
  }
  return path.dirname(resolved);
}

async function syncHashCacheFromDb(state: LocalIndexerState): Promise<void> {
  const db = getDb();
  const rows = await db
    .select({
      id: assets.id,
      contentHash: assets.contentHash,
      localPath: assets.localPath,
      status: assets.status,
      fileSizeBytes: assets.fileSizeBytes,
    })
    .from(assets);

  for (const row of rows) {
    if (row.status === 'indexed' || row.status === 'skipped_unusable') {
      state.indexedHashes[row.contentHash] = {
        assetId: row.id,
        localPath: row.localPath,
      };
    }
  }
  state.lastSyncAt = new Date().toISOString();
  await saveState(state);
  console.log(`[sync-db] Loaded ${Object.keys(state.indexedHashes).length} indexed hashes from Neon.`);
}

async function upsertAssetRow(
  disc: DiscoveredFile,
  hash: string,
  probe: MediaProbeResult,
  status: 'discovered' | 'proxied' | 'batch_submitted' | 'indexed' | 'skipped_unusable' | 'failed',
) {
  const cls = classifyConfiguredPath(disc.mediaRoot, disc.filePath);
  const db = getDb();
  const [row] = await db
    .insert(assets)
    .values({
      contentHash: hash,
      localPath: disc.filePath,
      mediaRoot: disc.mediaRoot,
      relativePath: cls.relativePath,
      projectFolder: cls.projectFolder,
      collection: cls.collection,
      filename: path.basename(disc.filePath),
      mediaType: probe.mediaType,
      is360: probe.is360,
      capturedAt: probe.capturedAt,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      aspectRatio: probe.aspectRatio,
      fps: probe.fps,
      codec: probe.codec,
      fileSizeBytes: probe.fileSizeBytes,
      gpsLat: probe.gpsLat,
      gpsLon: probe.gpsLon,
      status,
      indexedModel: GEMINI_ANALYSIS_MODEL,
      embeddingModel: GEMINI_EMBEDDING_MODEL,
    })
    .onConflictDoUpdate({
      target: assets.contentHash,
      set: {
        localPath: disc.filePath,
        mediaRoot: disc.mediaRoot,
        relativePath: cls.relativePath,
        projectFolder: cls.projectFolder,
        collection: cls.collection,
        filename: path.basename(disc.filePath),
        updatedAt: new Date(),
      },
    })
    .returning({ id: assets.id, status: assets.status });

  return { row: row!, cls };
}

async function deleteAssetCompletely(
  asset: { id: string; contentHash: string; localPath: string; filename: string },
  state: LocalIndexerState,
): Promise<void> {
  const db = getDb();
  const sceneRows = await db
    .select({ keyframeR2Key: scenes.keyframeR2Key })
    .from(scenes)
    .where(eq(scenes.assetId, asset.id));
  const r2Keys = sceneRows.map((s) => s.keyframeR2Key).filter(Boolean);
  if (r2Keys.length > 0) {
    const del = await deleteKeyframes(r2Keys);
    if (del.errors.length > 0) {
      console.warn(`[sync] R2 keyframe delete warnings for ${asset.filename}:`, del.errors);
    }
  }
  await db.delete(assets).where(eq(assets.id, asset.id));

  delete state.indexedHashes[asset.contentHash];
  for (const [knownPath, entry] of Object.entries(state.knownPaths)) {
    if (entry.assetId === asset.id || entry.contentHash === asset.contentHash) {
      delete state.knownPaths[knownPath];
    }
  }
  console.log(
    `[sync] Removed deleted asset: ${asset.filename} (${r2Keys.length} R2 keyframe(s) cleaned)`,
  );
}

async function ensureAssetWhisperTranscript(
  asset: {
    id: string;
    localPath: string;
    mediaType: 'video' | 'photo';
    hasAudio: boolean;
    filename: string;
  },
  tempDir: string,
  useWhisper: boolean,
  cache: Map<string, TranscriptWord[]>,
): Promise<TranscriptWord[] | null> {
  if (asset.mediaType !== 'video' || !useWhisper) return null;
  if (!(await isWhisperAvailable())) return null;
  if (cache.has(asset.id)) return cache.get(asset.id)!;

  try {
    const db = getDb();
    const [existing] = await db
      .select({ transcriptWords: assets.transcriptWords })
      .from(assets)
      .where(eq(assets.id, asset.id))
      .limit(1);
    if (existing && Array.isArray(existing.transcriptWords)) {
      cache.set(asset.id, existing.transcriptWords);
      return existing.transcriptWords;
    }

    const res = await transcribeVideoWithWhisper({
      srcPath: asset.localPath,
      tempDir,
    });
    await db
      .update(assets)
      .set({
        transcriptWords: res.words,
        transcriptModel: res.model,
        updatedAt: new Date(),
      })
      .where(eq(assets.id, asset.id));
    console.log(
      `[whisper] ${asset.filename}: ${res.words.length} word(s) in ${(res.elapsedMs / 1000).toFixed(1)}s`,
    );
    cache.set(asset.id, res.words);
    return res.words;
  } catch (err) {
    console.warn(`[whisper] Failed for ${asset.filename} (falling back to Gemini): ${String(err)}`);
    return null;
  }
}

async function persistScenesForAsset(
  item: ActiveBatchWaveItem,
  scenesList: Array<{
    start_sec: number;
    end_sec: number;
    summary: string;
    transcript: string;
    subjects: string[];
    tags: string[];
    mood?: string;
    lighting?: string;
    camera_motion?: string;
    visual_score: number;
    hook_score: number;
    has_speech: boolean;
    is_usable: boolean;
  }>,
  waveTempDir: string,
  assetWhisperWords: TranscriptWord[] | null = null,
): Promise<{ sceneCount: number; anyUsable: boolean }> {
  const db = getDb();
  let anyUsable = false;

  const existingRows = await db
    .select({ sceneIndex: scenes.sceneIndex, isUsable: scenes.isUsable })
    .from(scenes)
    .where(
      sql`${scenes.assetId} = ${item.assetId}::uuid AND ${scenes.textEmbedding} IS NOT NULL AND ${scenes.visualEmbedding} IS NOT NULL`,
    );
  const existingMap = new Map(existingRows.map((r) => [r.sceneIndex, r.isUsable]));

  for (let i = 0; i < scenesList.length; i++) {
    const sc = scenesList[i]!;
    if (sc.is_usable) anyUsable = true;

    const sceneIndex = item.chunkIndex * 1000 + i;
    if (existingMap.has(sceneIndex)) {
      if (existingMap.get(sceneIndex) || sc.is_usable) anyUsable = true;
      continue;
    }

    const startSec = item.mediaType === 'photo' ? 0 : item.chunkOffsetSec + Math.max(0, sc.start_sec);
    const rawEnd = item.mediaType === 'photo' ? 0 : item.chunkOffsetSec + Math.max(sc.start_sec, sc.end_sec);
    const endSec =
      item.mediaType === 'photo'
        ? 0
        : item.totalDurationSec
          ? Math.min(item.totalDurationSec, rawEnd)
          : rawEnd;
    const midSec = item.mediaType === 'photo' ? 0 : (startSec + endSec) / 2;

    const sliced =
      assetWhisperWords !== null && item.mediaType === 'video'
        ? sliceWordsForWindow(assetWhisperWords, startSec, endSec)
        : null;
    const finalTranscript = sliced?.text || sc.transcript || '';
    const finalWords = sliced && sliced.words.length > 0 ? sliced.words : null;
    const finalHasSpeech = (sliced && sliced.words.length > 0) || Boolean(sc.has_speech);

    const kfPath = path.join(waveTempDir, `kf_${item.assetId}_${sceneIndex}.jpg`);
    const kfBuf = await extractKeyframeJpeg({
      srcPath: item.localPath,
      outPath: kfPath,
      mediaType: item.mediaType,
      atSec: midSec,
      is360: item.is360,
      videoStreams: item.videoStreams,
    });

    const { key: r2Key, uri: r2Uri } = await uploadKeyframe(item.assetId, sceneIndex, kfBuf);

    const embText = buildSceneEmbeddingText({
      projectFolder: item.projectFolder,
      subFolder: item.subFolder,
      filename: item.filename,
      is360: item.is360,
      capturedAtIso: item.capturedAtIso,
      summary: sc.summary,
      transcript: finalTranscript,
      subjects: sc.subjects ?? [],
      tags: sc.tags ?? [],
      mood: sc.mood,
      lighting: sc.lighting,
    });

    const [textEmb, visualEmb] = await Promise.all([
      embedSceneText(embText),
      embedKeyframeImage(kfBuf),
    ]);
    await fs.rm(kfPath, { force: true }).catch(() => {});

    await db
      .insert(scenes)
      .values({
        assetId: item.assetId,
        sceneIndex,
        startSec,
        endSec,
        summary: sc.summary,
        transcript: finalTranscript,
        transcriptWords: finalWords,
        subjects: sc.subjects ?? [],
        tags: sc.tags ?? [],
        mood: sc.mood ?? 'neutral',
        lighting: sc.lighting ?? 'natural',
        cameraMotion: sc.camera_motion ?? 'static',
        visualScore: Math.min(10, Math.max(1, Math.round(sc.visual_score))),
        hookScore: Math.min(10, Math.max(1, Math.round(sc.hook_score))),
        hasSpeech: finalHasSpeech,
        isUsable: Boolean(sc.is_usable),
        keyframeR2Key: r2Key,
        keyframeUrl: r2Uri,
        textEmbedding: textEmb,
        visualEmbedding: visualEmb,
      })
      .onConflictDoUpdate({
        target: [scenes.assetId, scenes.sceneIndex],
        set: {
          startSec,
          endSec,
          summary: sc.summary,
          transcript: finalTranscript,
          transcriptWords: finalWords,
          subjects: sc.subjects ?? [],
          tags: sc.tags ?? [],
          mood: sc.mood ?? 'neutral',
          lighting: sc.lighting ?? 'natural',
          cameraMotion: sc.camera_motion ?? 'static',
          visualScore: Math.min(10, Math.max(1, Math.round(sc.visual_score))),
          hookScore: Math.min(10, Math.max(1, Math.round(sc.hook_score))),
          hasSpeech: finalHasSpeech,
          isUsable: Boolean(sc.is_usable),
          keyframeR2Key: r2Key,
          keyframeUrl: r2Uri,
          textEmbedding: textEmb,
          visualEmbedding: visualEmb,
        },
      });

    await new Promise((r) => setTimeout(r, 200));
  }

  return { sceneCount: scenesList.length, anyUsable };
}

async function finalizeActiveBatch(
  batchRec: ActiveBatchRecord,
  state: LocalIndexerState,
  pollIntervalMs: number,
  maxWaitMs: number,
  useWhisper = true,
): Promise<{
  succeeded: boolean;
  inputTokens: number;
  outputTokens: number;
  sceneCount: number;
  actualUsd: number;
}> {
  const deadline = Date.now() + maxWaitMs;
  let job = await getGeminiBatchStatus(batchRec.geminiBatchName);
  console.log(`[batch] ${batchRec.geminiBatchName} state=${job.state}`);

  while (!isTerminalBatchState(String(job.state))) {
    if (Date.now() > deadline) {
      throw new Error(`Batch ${batchRec.geminiBatchName} still in state ${job.state} after timeout`);
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    job = await getGeminiBatchStatus(batchRec.geminiBatchName);
    console.log(`[batch] ${batchRec.geminiBatchName} state=${job.state}`);
  }

  const db = getDb();
  const filesToDelete = [...batchRec.uploadedFileNames, batchRec.jsonlFileName].filter(Boolean);
  // Batch output files (`files/batch-<id>`) exceed the 40-char DeleteFile API limit and auto-expire.
  if (job.dest?.fileName && !job.dest.fileName.startsWith('files/batch-')) {
    filesToDelete.push(job.dest.fileName);
  }

  let shouldRemoveFromActive = false;

  try {
    await fs.mkdir(batchRec.waveTempDir, { recursive: true });

    if (filesToDelete.length > 0) {
      const del = await deleteGeminiFiles(filesToDelete);
      console.log(`[cleanup] Deleted ${del.deleted} Gemini Files API object(s) (errors=${del.errors.length}).`);
      if (del.errors.length) {
        console.warn('[cleanup] Warnings:', del.errors);
      }
      batchRec.uploadedFileNames = [];
      batchRec.jsonlFileName = '';
      await saveState(state);
    }

    if (job.state !== JobState.JOB_STATE_SUCCEEDED || !job.dest?.fileName) {
      shouldRemoveFromActive = true;
      const errMsg = job.error?.message ?? `Batch ended in state ${job.state}`;
      await db
        .update(batchJobs)
        .set({ status: String(job.state), completedAt: new Date() })
        .where(eq(batchJobs.geminiBatchName, batchRec.geminiBatchName));
      throw new Error(`Batch failed: ${errMsg}`);
    }

    const entries = await downloadAndParseBatchResults(job.dest.fileName, batchRec.waveTempDir);
    const byKey = new Map(entries.map((e) => [e.key, e]));

    let totalInput = 0;
    let totalOutput = 0;
    let totalScenes = 0;
    const assetUsableMap = new Map<string, boolean>();
    const assetErrorMap = new Map<string, string>();
    const whisperCache = new Map<string, TranscriptWord[]>();

    for (const item of batchRec.waveItems) {
      const res = byKey.get(item.key);
      if (!res || !res.parsed) {
        assetErrorMap.set(item.assetId, res?.error ?? 'Missing batch result');
        continue;
      }
      totalInput += res.inputTokens;
      totalOutput += res.outputTokens;

      const whisperWords = await ensureAssetWhisperTranscript(
        {
          id: item.assetId,
          localPath: item.localPath,
          mediaType: item.mediaType,
          hasAudio: item.hasAudio,
          filename: item.filename,
        },
        batchRec.waveTempDir,
        useWhisper,
        whisperCache,
      );

      const { sceneCount, anyUsable } = await persistScenesForAsset(
        item,
        res.parsed.scenes,
        batchRec.waveTempDir,
        whisperWords,
      );
      totalScenes += sceneCount;
      assetUsableMap.set(item.assetId, (assetUsableMap.get(item.assetId) ?? false) || anyUsable);
    }

    const seenAssets = new Set<string>();
    for (const item of batchRec.waveItems) {
      if (seenAssets.has(item.assetId)) continue;
      seenAssets.add(item.assetId);

      const err = assetErrorMap.get(item.assetId);
      if (err) {
        await db
          .update(assets)
          .set({ status: 'failed', errorMessage: err, updatedAt: new Date() })
          .where(eq(assets.id, item.assetId));
        continue;
      }
      const isUsable = assetUsableMap.get(item.assetId) ?? false;
      const finalStatus = isUsable ? 'indexed' : 'skipped_unusable';
      await db
        .update(assets)
        .set({ status: finalStatus, errorMessage: null, updatedAt: new Date() })
        .where(eq(assets.id, item.assetId));

      state.indexedHashes[item.contentHash] = { assetId: item.assetId, localPath: item.localPath };
      const st = await fs.stat(item.localPath);
      state.knownPaths[item.localPath] = {
        size: st.size,
        mtimeMs: st.mtimeMs,
        contentHash: item.contentHash,
        status: finalStatus,
        assetId: item.assetId,
      };
    }

    await db
      .update(batchJobs)
      .set({
        status: String(job.state),
        actualInputTokens: totalInput,
        actualOutputTokens: totalOutput,
        completedAt: new Date(),
      })
      .where(eq(batchJobs.geminiBatchName, batchRec.geminiBatchName));

    shouldRemoveFromActive = true;
    const actualUsd = calculateActualCostUsd(totalInput, totalOutput, totalScenes, 'batch');
    return { succeeded: true, inputTokens: totalInput, outputTokens: totalOutput, sceneCount: totalScenes, actualUsd };
  } finally {
    await removeWaveTempDir(batchRec.waveTempDir);
    console.log(`[cleanup] Removed local temp dir ${batchRec.waveTempDir}`);

    if (shouldRemoveFromActive) {
      state.activeBatches = state.activeBatches.filter((b) => b.geminiBatchName !== batchRec.geminiBatchName);
    }
    await saveState(state);
  }
}

async function runScan(args: ParsedArgs): Promise<void> {
  const state = await loadState();
  if (args.syncDb) {
    await syncHashCacheFromDb(state);
  }

  // First finish any pending active batches tracked locally
  for (const active of [...state.activeBatches]) {
    const res = await finalizeActiveBatch(active, state, 15_000, 45 * 60_000, args.useWhisper);
    console.log(
      `[resumed batch done] scenes=${res.sceneCount} in=${res.inputTokens} out=${res.outputTokens} actualUsd=$${res.actualUsd.toFixed(6)}`,
    );
  }

  let discovered: DiscoveredFile[];
  let mountedRoots = new Set<string>();
  let rootFileCounts = new Map<string, number>();

  if (args.files.length > 0) {
    discovered = [];
    for (const fp of args.files) {
      const st = await fs.stat(fp);
      discovered.push({
        filePath: path.resolve(fp),
        mediaRoot: findMatchingRoot(fp, args.roots),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }
  } else {
    // Discover ALL files across mounted roots (both business & personal) BEFORE filtering
    // so cross-collection moves and deletions are always reconciled accurately.
    const disc = await discoverMediaFiles(args.roots);
    discovered = disc.files;
    mountedRoots = disc.mountedRoots;
    rootFileCounts = disc.rootFileCounts;
  }

  console.log(`[scan] Discovered ${discovered.length} candidate media file(s).`);

  const projectSet = args.projects.length > 0 ? new Set(args.projects) : null;
  const doFullReconcile =
    (args.command === 'sync' || args.reconcileOnly) &&
    args.files.length === 0 &&
    args.projects.length === 0 &&
    !args.pathPrefix &&
    args.limit === null;
  const presentHashes = new Set<string>();
  const seenPendingHashes = new Set<string>();
  let skippedCount = 0;
  let dupSkippedCount = 0;
  let movedCount = 0;
  let deletedCount = 0;
  let probeFailedCount = 0;
  const pending: Array<{ disc: DiscoveredFile; hash: string; probe: MediaProbeResult }> = [];

  for (const disc of discovered) {
    const clsFast = classifyConfiguredPath(disc.mediaRoot, disc.filePath);
    // During targeted/business-only scans (not full reconcile), skip personal & out-of-prefix files BEFORE hashing
    if (!doFullReconcile && args.files.length === 0) {
      if (!args.includePersonal && clsFast.collection !== 'business') continue;
      if (projectSet && !projectSet.has(clsFast.projectFolder.toLowerCase())) continue;
      if (args.pathPrefix) {
        const relLower = clsFast.relativePath.toLowerCase();
        if (relLower !== args.pathPrefix && !relLower.startsWith(`${args.pathPrefix}/`)) continue;
      }
    }

    // Fast path: unchanged known path already indexed
    const known = state.knownPaths[disc.filePath];
    if (
      known &&
      known.size === disc.size &&
      Math.abs(known.mtimeMs - disc.mtimeMs) < 1 &&
      (known.status === 'indexed' || known.status === 'skipped_unusable')
    ) {
      presentHashes.add(known.contentHash);
      skippedCount++;
      continue;
    }

    const { hash } = await computeContentHash(disc.filePath, disc.size);
    const existing = state.indexedHashes[hash];
    if (existing) {
      presentHashes.add(hash);
      if (existing.localPath !== disc.filePath) {
        // Check if original path still exists on disk — if so, this is a duplicate copy, NOT a move!
        let originalExists = false;
        try {
          await fs.access(existing.localPath);
          originalExists = true;
        } catch {
          originalExists = false;
        }
        if (originalExists) {
          dupSkippedCount++;
          skippedCount++;
          continue;
        }

        // File moved or renamed anywhere on the drive (including business <-> personal): $0 API spend!
        const cls = clsFast;
        if (!args.dryRun) {
          const db = getDb();
          await db
            .update(assets)
            .set({
              localPath: disc.filePath,
              mediaRoot: disc.mediaRoot,
              relativePath: cls.relativePath,
              projectFolder: cls.projectFolder,
              collection: cls.collection,
              filename: path.basename(disc.filePath),
              updatedAt: new Date(),
            })
            .where(eq(assets.contentHash, hash));
          delete state.knownPaths[existing.localPath];
          state.indexedHashes[hash] = { assetId: existing.assetId, localPath: disc.filePath };
          state.knownPaths[disc.filePath] = {
            size: disc.size,
            mtimeMs: disc.mtimeMs,
            contentHash: hash,
            status: 'indexed',
            assetId: existing.assetId,
          };
          await saveState(state);
        }
        console.log(
          `[sync] ${args.dryRun ? 'Would move' : 'Moved'} ($0): ${existing.localPath} -> ${disc.filePath} (${cls.collection})`,
        );
        movedCount++;
      } else {
        state.knownPaths[disc.filePath] = {
          size: disc.size,
          mtimeMs: disc.mtimeMs,
          contentHash: hash,
          status: 'indexed',
          assetId: existing.assetId,
        };
        skippedCount++;
      }
      continue;
    }

    if (args.reconcileOnly) continue;

    if (!args.includePersonal && clsFast.collection !== 'business') continue;
    if (projectSet && !projectSet.has(clsFast.projectFolder.toLowerCase())) continue;
    if (args.pathPrefix) {
      const relLower = clsFast.relativePath.toLowerCase();
      if (relLower !== args.pathPrefix && !relLower.startsWith(`${args.pathPrefix}/`)) continue;
    }
    if (seenPendingHashes.has(hash)) {
      dupSkippedCount++;
      skippedCount++;
      continue;
    }
    if (args.limit !== null && pending.length >= args.limit) continue;

    let probe: MediaProbeResult;
    try {
      probe = await probeMediaFile(disc.filePath);
    } catch (err) {
      probeFailedCount++;
      console.warn(`[warn] Probe failed, skipping ${disc.filePath}: ${String(err)}`);
      continue;
    }

    if (probe.mediaType === 'video' && probe.videoStreams === 0) {
      console.warn(
        `[warn] Video has 0 video streams (empty/corrupt stub), marking skipped_unusable: ${disc.filePath}`,
      );
      if (!args.dryRun) {
        const db = getDb();
        const { row } = await upsertAssetRow(disc, hash, probe, 'skipped_unusable');
        await db
          .update(assets)
          .set({
            status: 'skipped_unusable',
            errorMessage: 'No video stream found (empty/corrupt stub)',
            updatedAt: new Date(),
          })
          .where(eq(assets.id, row.id));
        state.indexedHashes[hash] = { assetId: row.id, localPath: disc.filePath };
        state.knownPaths[disc.filePath] = {
          size: disc.size,
          mtimeMs: disc.mtimeMs,
          contentHash: hash,
          status: 'skipped_unusable',
          assetId: row.id,
        };
        await saveState(state);
      }
      skippedCount++;
      continue;
    }

    seenPendingHashes.add(hash);
    pending.push({ disc, hash, probe });
  }

  // Safe deletion reconciliation (only on full-root sync/reconcile when drives are mounted & non-empty)
  if (doFullReconcile) {
    const db = getDb();
    for (const root of mountedRoots) {
      const fileCountOnRoot = rootFileCounts.get(root) ?? 0;
      if (fileCountOnRoot === 0) {
        console.warn(`[warn] Root ${root} is empty or unreadable; skipping deletion check for safety.`);
        continue;
      }

      const dbRootAssets = await db
        .select({
          id: assets.id,
          contentHash: assets.contentHash,
          localPath: assets.localPath,
          filename: assets.filename,
        })
        .from(assets)
        .where(eq(assets.mediaRoot, root));

      const missingCandidates = [];
      for (const a of dbRootAssets) {
        if (presentHashes.has(a.contentHash)) {
          fileIsBack(state, a.localPath);
          continue;
        }
        try {
          await fs.access(a.localPath);
          // File still exists on disk (e.g. ignored dir or concurrent copy) — never delete!
          fileIsBack(state, a.localPath);
        } catch {
          missingCandidates.push(a);
        }
      }

      if (missingCandidates.length === 0) continue;

      if (
        dbRootAssets.length >= 20 &&
        missingCandidates.length / dbRootAssets.length > 0.5 &&
        !args.allowMassDelete
      ) {
        console.warn(
          `[warn] Safety stop: ${missingCandidates.length}/${dbRootAssets.length} assets appear missing on ${root}. Re-run with --allow-mass-delete if intentional.`,
        );
        continue;
      }

      let held = 0;
      for (const missing of missingCandidates) {
        // A dry run looks at a copy, so it never starts the clock.
        const noted = args.dryRun ? { ...state, missingSince: { ...state.missingSince } } : state;
        if (!isGoneForGood(noted, missing.localPath)) {
          held++;
          continue;
        }
        if (args.dryRun) {
          console.log(`[dry-run] Would delete missing asset: ${missing.localPath}`);
        } else {
          await deleteAssetCompletely(missing, state);
          fileIsBack(state, missing.localPath);
        }
        deletedCount++;
      }
      if (held > 0) {
        console.log(`[sync] Kept the analysis of ${held} missing file(s). It is removed after ${MISSING_HOLD_DAYS} days.`);
      }
    }
    if (!args.dryRun) {
      await saveState(state);
    }
  }

  console.log(
    `[scan] skipped=${skippedCount} duplicates=${dupSkippedCount} moved=${movedCount} deleted=${deletedCount} probeFailed=${probeFailedCount} queued=${pending.length}`,
  );

  if (args.reconcileOnly || pending.length === 0) {
    await saveState(state);
    console.log(
      args.reconcileOnly
        ? '[sync] Reconcile-only complete. $0.00 spent.'
        : '[scan] Nothing new to index. $0.00 spent.',
    );
    return;
  }

  const estimate = estimateIndexCostUsd(
    pending.map((p) => ({ mediaType: p.probe.mediaType, durationSec: p.probe.durationSec })),
    args.mode,
  );
  console.log(
    `[cost-gate] mode=${args.mode} estInput=${estimate.inputTokens} estOutput=${estimate.outputTokens} estTotal=$${estimate.totalUsd.toFixed(6)} (cap=$${args.maxEstimatedUsd.toFixed(2)})`,
  );

  if (estimate.totalUsd > args.maxEstimatedUsd) {
    throw new Error(
      `Estimated cost $${estimate.totalUsd.toFixed(4)} exceeds --max-estimated-usd $${args.maxEstimatedUsd.toFixed(2)}. Aborting safely.`,
    );
  }

  if (args.dryRun) {
    for (const p of pending) {
      const cls = classifyConfiguredPath(p.disc.mediaRoot, p.disc.filePath);
      console.log(
        `  [dry-run] ${cls.collection} | ${p.probe.mediaType}${p.probe.is360 ? ' (360)' : ''} | ${p.probe.aspectRatio} | ${p.disc.filePath}`,
      );
    }
    return;
  }

  // Rolling proxy wave execution (bounded by --wave-max-gb and --wave-max-items)
  const waveMaxBytes = args.waveMaxGb * 1024 * 1024 * 1024;
  let waveId = `wave-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let waveTempDir = await createWaveTempDir(waveId);
  let waveProxyBytes = 0;
  let waveItems: ActiveBatchWaveItem[] = [];
  let failedAssetsCount = 0;
  let totalWaveScenes = 0;
  let totalWaveInput = 0;
  let totalWaveOutput = 0;
  let totalWaveUsd = 0;

  const flushWave = async () => {
    if (waveItems.length === 0) {
      await removeWaveTempDir(waveTempDir);
      return;
    }

    const waveEst = estimateIndexCostUsd(
      waveItems.map((w) => ({
        mediaType: w.mediaType,
        durationSec: w.mediaType === 'video' ? w.chunkDurationSec : undefined,
      })),
      args.mode,
    );

    if (args.mode === 'realtime') {
      const filesToDelete = waveItems.map((w) => w.uploadedFileName);
      let totalIn = 0;
      let totalOut = 0;
      let totalScenes = 0;
      try {
        const whisperCache = new Map<string, TranscriptWord[]>();
        for (const item of waveItems) {
          const prompt = buildEditorialPrompt({
            projectFolder: item.projectFolder,
            subFolder: item.subFolder,
            filename: item.filename,
            mediaType: item.mediaType,
            is360: item.is360,
            collection: item.collection,
            durationSec: item.chunkDurationSec,
            chunkOffsetSec: item.chunkOffsetSec,
            capturedAtIso: item.capturedAtIso,
            gpsLat: item.gpsLat,
            gpsLon: item.gpsLon,
          }, activeProfileMarkdown);
          const res = await analyzeRealtime(item.uploadedFileUri, item.uploadedMimeType, prompt);
          totalIn += res.inputTokens;
          totalOut += res.outputTokens;
          const whisperWords = await ensureAssetWhisperTranscript(
            {
              id: item.assetId,
              localPath: item.localPath,
              mediaType: item.mediaType,
              hasAudio: item.hasAudio,
              filename: item.filename,
            },
            waveTempDir,
            args.useWhisper,
            whisperCache,
          );
          const { sceneCount, anyUsable } = await persistScenesForAsset(
            item,
            res.parsed.scenes,
            waveTempDir,
            whisperWords,
          );
          totalScenes += sceneCount;
          const db = getDb();
          const finalStatus = anyUsable ? 'indexed' : 'skipped_unusable';
          await db
            .update(assets)
            .set({ status: finalStatus, updatedAt: new Date() })
            .where(eq(assets.id, item.assetId));
          state.indexedHashes[item.contentHash] = { assetId: item.assetId, localPath: item.localPath };
          const st = await fs.stat(item.localPath);
          state.knownPaths[item.localPath] = {
            size: st.size,
            mtimeMs: st.mtimeMs,
            contentHash: item.contentHash,
            status: finalStatus,
            assetId: item.assetId,
          };
        }
        const actualUsd = calculateActualCostUsd(totalIn, totalOut, totalScenes, 'realtime');
        totalWaveScenes += totalScenes;
        totalWaveInput += totalIn;
        totalWaveOutput += totalOut;
        totalWaveUsd += actualUsd;
        console.log(
          `[realtime done] scenes=${totalScenes} in=${totalIn} out=${totalOut} actualUsd=$${actualUsd.toFixed(6)}`,
        );
      } finally {
        await deleteGeminiFiles(filesToDelete);
        await removeWaveTempDir(waveTempDir);
        await saveState(state);
      }
      return;
    }

    // Batch API mode (50% off)
    const entries: BatchRequestEntry[] = waveItems.map((item) => ({
      key: item.key,
      fileUri: item.uploadedFileUri,
      mimeType: item.uploadedMimeType,
      prompt: buildEditorialPrompt({
        projectFolder: item.projectFolder,
        subFolder: item.subFolder,
        filename: item.filename,
        mediaType: item.mediaType,
        is360: item.is360,
        collection: item.collection,
        durationSec: item.chunkDurationSec,
        chunkOffsetSec: item.chunkOffsetSec,
        capturedAtIso: item.capturedAtIso,
        gpsLat: item.gpsLat,
        gpsLon: item.gpsLon,
      }, activeProfileMarkdown),
    }));

    const submitted = await submitGeminiBatch(entries, waveTempDir, waveId);
    console.log(
      `[batch] Submitted ${submitted.batchName} (${waveItems.length} item(s), ${(waveProxyBytes / 1e6).toFixed(1)} MB, est=$${waveEst.totalUsd.toFixed(4)})`,
    );

    const db = getDb();
    const assetIds = [...new Set(waveItems.map((w) => w.assetId))];
    await db.insert(batchJobs).values({
      geminiBatchName: submitted.batchName,
      assetIds,
      status: submitted.state,
      estimatedCostUsd: waveEst.totalUsd.toFixed(6),
    });

    const record: ActiveBatchRecord = {
      geminiBatchName: submitted.batchName,
      waveId,
      waveTempDir,
      jsonlFileName: submitted.jsonlFileName,
      uploadedFileNames: waveItems.map((w) => w.uploadedFileName),
      waveItems,
      estimatedCostUsd: waveEst.totalUsd,
      submittedAt: new Date().toISOString(),
    };
    state.activeBatches.push(record);
    await saveState(state);

    const pollMs = waveItems.length <= 10 ? 10_000 : 30_000;
    const outcome = await finalizeActiveBatch(record, state, pollMs, 45 * 60_000, args.useWhisper);
    totalWaveScenes += outcome.sceneCount;
    totalWaveInput += outcome.inputTokens;
    totalWaveOutput += outcome.outputTokens;
    totalWaveUsd += outcome.actualUsd;
    console.log(
      `[batch done] wave=${waveId} scenes=${outcome.sceneCount} inputTokens=${outcome.inputTokens} outputTokens=${outcome.outputTokens} actualUsd=$${outcome.actualUsd.toFixed(6)}`,
    );
  };

  try {
    for (let idx = 0; idx < pending.length; idx++) {
      const item = pending[idx]!;
      let assetId: string | null = null;
      const assetItems: ActiveBatchWaveItem[] = [];
      const assetLocalFiles: string[] = [];
      let assetBytes = 0;

      try {
        console.log(
          `[proxy] ${idx + 1}/${pending.length} ${path.basename(item.disc.filePath)} (${item.probe.mediaType}${item.probe.is360 ? ' 360' : ''}${item.probe.durationSec ? `, ${Math.round(item.probe.durationSec)}s` : ''})`,
        );
        const { row, cls } = await upsertAssetRow(item.disc, item.hash, item.probe, 'proxied');
        assetId = row.id;

        if (item.probe.mediaType === 'photo') {
          const proxyPath = path.join(waveTempDir, `${assetId}.jpg`);
          assetLocalFiles.push(proxyPath);
          const proxyBytes = await createPhotoProxy({ srcPath: item.disc.filePath, outPath: proxyPath });
          const uploaded = await uploadProxyToGemini(proxyPath, 'image/jpeg');
          assetBytes += proxyBytes;
          assetItems.push({
            key: `${assetId}_0`,
            assetId,
            localPath: item.disc.filePath,
            mediaRoot: item.disc.mediaRoot,
            relativePath: cls.relativePath,
            projectFolder: cls.projectFolder,
            subFolder: cls.subFolder,
            collection: cls.collection,
            filename: path.basename(item.disc.filePath),
            contentHash: item.hash,
            mediaType: 'photo',
            is360: item.probe.is360,
            chunkIndex: 0,
            chunkOffsetSec: 0,
            chunkDurationSec: 0,
            totalDurationSec: null,
            proxyPath,
            uploadedFileName: uploaded.name,
            uploadedFileUri: uploaded.uri,
            uploadedMimeType: uploaded.mimeType,
            hasAudio: false,
            videoStreams: 0,
            capturedAtIso: item.probe.capturedAt?.toISOString() ?? null,
            gpsLat: item.probe.gpsLat,
            gpsLon: item.probe.gpsLon,
          });
        } else {
          const totalDur = Math.max(0.2, item.probe.durationSec ?? 10);
          const numChunks = Math.max(1, Math.ceil(totalDur / VIDEO_CHUNK_MAX_SEC));
          for (let chunkIdx = 0; chunkIdx < numChunks; chunkIdx++) {
            const offset = chunkIdx * VIDEO_CHUNK_MAX_SEC;
            const dur = Math.min(VIDEO_CHUNK_MAX_SEC, totalDur - offset);
            const proxyPath = path.join(waveTempDir, `${assetId}_c${chunkIdx}.mp4`);
            assetLocalFiles.push(proxyPath);
            const proxyBytes = await createVideoProxy({
              srcPath: item.disc.filePath,
              outPath: proxyPath,
              offsetSec: offset,
              durationSec: dur,
              hasAudio: item.probe.hasAudio,
              is360: item.probe.is360,
              videoStreams: item.probe.videoStreams,
            });
            const uploaded = await uploadProxyToGemini(proxyPath, 'video/mp4');
            assetBytes += proxyBytes;
            assetItems.push({
              key: `${assetId}_${chunkIdx}`,
              assetId,
              localPath: item.disc.filePath,
              mediaRoot: item.disc.mediaRoot,
              relativePath: cls.relativePath,
              projectFolder: cls.projectFolder,
              subFolder: cls.subFolder,
              collection: cls.collection,
              filename: path.basename(item.disc.filePath),
              contentHash: item.hash,
              mediaType: 'video',
              is360: item.probe.is360,
              chunkIndex: chunkIdx,
              chunkOffsetSec: offset,
              chunkDurationSec: dur,
              totalDurationSec: item.probe.durationSec,
              proxyPath,
              uploadedFileName: uploaded.name,
              uploadedFileUri: uploaded.uri,
              uploadedMimeType: uploaded.mimeType,
              hasAudio: item.probe.hasAudio,
              videoStreams: item.probe.videoStreams,
              capturedAtIso: item.probe.capturedAt?.toISOString() ?? null,
              gpsLat: item.probe.gpsLat,
              gpsLon: item.probe.gpsLon,
            });
          }
        }

        waveItems.push(...assetItems);
        waveProxyBytes += assetBytes;
      } catch (err) {
        failedAssetsCount++;
        console.warn(`[warn] Asset failed during proxy/upload (${item.disc.filePath}): ${String(err)}`);
        if (assetItems.length > 0) {
          await deleteGeminiFiles(assetItems.map((w) => w.uploadedFileName)).catch(() => {});
        }
        for (const lf of assetLocalFiles) {
          await fs.rm(lf, { force: true }).catch(() => {});
        }
        if (assetId) {
          const db = getDb();
          await db
            .update(assets)
            .set({ status: 'failed', errorMessage: String(err).slice(0, 1000), updatedAt: new Date() })
            .where(eq(assets.id, assetId))
            .catch(() => {});
        }
        continue;
      }

      if ((idx + 1) % 10 === 0 || idx + 1 === pending.length) {
        console.log(
          `[wave] Prepared ${idx + 1}/${pending.length} (waveItems=${waveItems.length}, waveMB=${(waveProxyBytes / 1e6).toFixed(1)}, failed=${failedAssetsCount})`,
        );
      }

      if (waveProxyBytes >= waveMaxBytes || waveItems.length >= args.waveMaxItems) {
        await flushWave();
        waveId = `wave-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        waveTempDir = await createWaveTempDir(waveId);
        waveProxyBytes = 0;
        waveItems = [];
      }
    }

    await flushWave();
  } catch (err) {
    // Cleanup any uploaded files & temp dir if wave failed before batch submission
    if (waveItems.length > 0) {
      const stillActive = state.activeBatches.some((b) => b.waveId === waveId);
      if (!stillActive) {
        await deleteGeminiFiles(waveItems.map((w) => w.uploadedFileName)).catch(() => {});
        await removeWaveTempDir(waveTempDir).catch(() => {});
      }
    }
    throw err;
  }
  console.log(
    `[scan] Complete. totalScenes=${totalWaveScenes} totalIn=${totalWaveInput} totalOut=${totalWaveOutput} totalActualUsd=$${totalWaveUsd.toFixed(6)} failedAssets=${failedAssetsCount} probeFailed=${probeFailedCount}`,
  );
}

async function runStatus(args: ParsedArgs): Promise<void> {
  const state = await loadState();
  const { files } = await discoverMediaFiles(args.roots);
  let business = 0;
  let personal = 0;
  let cachedIndexed = 0;
  for (const f of files) {
    const cls = classifyConfiguredPath(f.mediaRoot, f.filePath);
    if (cls.collection === 'personal') personal++;
    else business++;
    if (state.knownPaths[f.filePath]?.status === 'indexed') cachedIndexed++;
  }
  console.log(`Media roots: ${args.roots.join(', ')}`);
  console.log(`Discovered: ${files.length} (business=${business}, personal=${personal})`);
  console.log(`Local state indexed paths: ${cachedIndexed}`);
  console.log(`Local state indexed hashes: ${Object.keys(state.indexedHashes).length}`);
  console.log(`Active in-flight Gemini batches: ${state.activeBatches.length}`);

  if (args.checkDb) {
    const db = getDb();
    const assetCounts = await db
      .select({
        collection: assets.collection,
        status: assets.status,
        count: sql<number>`count(*)::int`,
      })
      .from(assets)
      .groupBy(assets.collection, assets.status);
    console.log('Neon DB asset counts:', assetCounts);
  }
}

async function runWatch(args: ParsedArgs): Promise<void> {
  console.log(`[watch] Starting incremental watcher on: ${args.roots.join(', ')}`);
  console.log('[watch] Zero idle Neon polling enabled (tracks adds, moves, and deletes).');

  const addedQueue = new Set<string>();
  const unlinkedQueue = new Set<string>();
  let debounceTimer: NodeJS.Timeout | null = null;
  let running = false;

  const scheduleFlush = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void flush();
    }, 120_000);
  };

  const flush = async () => {
    if (running || (addedQueue.size === 0 && unlinkedQueue.size === 0)) return;
    running = true;
    const addedFiles = [...addedQueue];
    const unlinkedFiles = [...unlinkedQueue];
    addedQueue.clear();
    unlinkedQueue.clear();

    try {
      // 1. Process added files FIRST so moved/renamed files match by contentHash at $0!
      if (addedFiles.length > 0) {
        await runScan({
          ...args,
          command: 'scan',
          files: addedFiles,
          mode: 'batch',
        });
        const state = await loadState();
        for (const added of addedFiles) fileIsBack(state, path.resolve(added));
        await saveState(state);
      }

      // 2. Note files that disappeared. The watcher never deletes: a file in the Trash can come back,
      //    and its analysis was paid for. `sync` removes it once it has been gone for the waiting time.
      if (unlinkedFiles.length > 0) {
        const state = await loadState();
        let stateChanged = false;
        for (const unlinkedPath of unlinkedFiles) {
          const resolved = path.resolve(unlinkedPath);
          const known = state.knownPaths[resolved];
          if (!known?.assetId) continue;
          const activeHashPath = state.indexedHashes[known.contentHash]?.localPath;
          if (activeHashPath && activeHashPath !== resolved) continue; // Moved to a new path!

          const root = findMatchingRoot(resolved, args.roots);
          try {
            await fs.access(root);
          } catch {
            console.warn(`[watch] Root unmounted, skipping delete for ${resolved}`);
            continue;
          }
          try {
            await fs.access(resolved);
            continue; // Still exists on disk
          } catch {
            // Confirmed deleted on a mounted root
          }

          isGoneForGood(state, resolved);
          stateChanged = true;
          console.log(`[watch] ${path.basename(resolved)} is gone. Its analysis is kept for ${MISSING_HOLD_DAYS} days.`);
        }
        if (stateChanged) await saveState(state);
      }
    } catch (err) {
      console.error('[watch] Sync error:', err);
    } finally {
      running = false;
    }
  };

  const watcher = chokidar.watch(args.roots, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 5000, pollInterval: 1000 },
    ignored: (filePath: string) => {
      const base = path.basename(filePath);
      if (base.startsWith('._') || base === '.DS_Store') return true;
      return shouldIgnoreConfiguredDir(base);
    },
  });

  watcher.on('add', (filePath: string) => {
    if (shouldIgnoreFile(path.basename(filePath)) || !getMediaType(filePath)) return;
    console.log(`[watch] Detected new/moved media: ${filePath}`);
    unlinkedQueue.delete(filePath);
    addedQueue.add(filePath);
    scheduleFlush();
  });

  watcher.on('unlink', (filePath: string) => {
    if (shouldIgnoreFile(path.basename(filePath)) || !getMediaType(filePath)) return;
    console.log(`[watch] Detected removed media: ${filePath}`);
    addedQueue.delete(filePath);
    unlinkedQueue.add(filePath);
    scheduleFlush();
  });

  watcher.on('error', (err: unknown) => {
    console.warn('[watch] Watcher error (drive unmounted?):', String(err));
  });

  // Poll Gemini Batch API (NOT Neon!) every 5 min ONLY if local activeBatches is non-empty
  setInterval(async () => {
    if (running) return;
    const state = await loadState();
    if (state.activeBatches.length === 0) return;
    running = true;
    try {
      for (const active of [...state.activeBatches]) {
        const job = await getGeminiBatchStatus(active.geminiBatchName);
        if (isTerminalBatchState(String(job.state))) {
          await finalizeActiveBatch(active, state, 10_000, 60_000, args.useWhisper);
        }
      }
    } catch (err) {
      console.error('[watch] Batch check error:', err);
    } finally {
      running = false;
    }
  }, 5 * 60_000);

  // Keep process alive
  await new Promise(() => {});
}

async function runRecoverBatch(batchName: string): Promise<void> {
  const state = await loadState();
  const db = getDb();

  const [batchJob] = await db
    .select()
    .from(batchJobs)
    .where(eq(batchJobs.geminiBatchName, batchName))
    .limit(1);
  if (!batchJob) {
    throw new Error(`No batch_jobs row found for ${batchName}`);
  }

  const assetRows = await db.select().from(assets).where(inArray(assets.id, batchJob.assetIds));
  const assetMap = new Map(assetRows.map((a) => [a.id, a]));

  const job = await getGeminiBatchStatus(batchName);
  console.log(`[recover-batch] ${batchName} state=${job.state} dest=${job.dest?.fileName ?? '(none)'}`);
  if (job.state !== JobState.JOB_STATE_SUCCEEDED || !job.dest?.fileName) {
    throw new Error(`Batch ${batchName} is not succeeded or missing dest.fileName (state=${job.state})`);
  }

  const waveTempDir = await createWaveTempDir(`recover-${Date.now()}`);
  try {
    const entries = await downloadAndParseBatchResults(job.dest.fileName, waveTempDir);
    console.log(`[recover-batch] Downloaded ${entries.length} result entries from ${job.dest.fileName}`);

    let totalInput = 0;
    let totalOutput = 0;
    let totalScenes = 0;
    const assetUsableMap = new Map<string, boolean>();
    const assetErrorMap = new Map<string, string>();
    const seenItems: ActiveBatchWaveItem[] = [];
    const whisperCache = new Map<string, TranscriptWord[]>();

    for (let idx = 0; idx < entries.length; idx++) {
      const res = entries[idx]!;
      const sep = res.key.lastIndexOf('_');
      if (sep <= 0) {
        console.warn(`[recover-batch] Skipping malformed key: ${res.key}`);
        continue;
      }
      const assetId = res.key.slice(0, sep);
      const chunkIndex = Number(res.key.slice(sep + 1));
      const asset = assetMap.get(assetId);
      if (!asset) {
        console.warn(`[recover-batch] Asset missing in DB for key=${res.key}`);
        continue;
      }

      const cls = classifyConfiguredPath(asset.mediaRoot, asset.localPath);
      const chunkOffsetSec = asset.mediaType === 'photo' ? 0 : chunkIndex * VIDEO_CHUNK_MAX_SEC;
      const totalDurationSec = asset.durationSec;
      const chunkDurationSec =
        asset.mediaType === 'photo'
          ? 0
          : Math.min(VIDEO_CHUNK_MAX_SEC, Math.max(0.2, (totalDurationSec ?? 10) - chunkOffsetSec));

      const item: ActiveBatchWaveItem = {
        key: res.key,
        assetId: asset.id,
        localPath: asset.localPath,
        mediaRoot: asset.mediaRoot,
        relativePath: cls.relativePath,
        projectFolder: cls.projectFolder,
        subFolder: cls.subFolder,
        collection: cls.collection,
        filename: asset.filename,
        contentHash: asset.contentHash,
        mediaType: asset.mediaType,
        is360: asset.is360,
        chunkIndex,
        chunkOffsetSec,
        chunkDurationSec,
        totalDurationSec,
        proxyPath: '',
        uploadedFileName: '',
        uploadedFileUri: '',
        uploadedMimeType: '',
        hasAudio: asset.mediaType === 'video',
        videoStreams: asset.is360 ? 2 : asset.mediaType === 'video' ? 1 : 0,
      };
      seenItems.push(item);

      if (!res.parsed) {
        assetErrorMap.set(item.assetId, res.error ?? 'Missing batch result');
        continue;
      }
      totalInput += res.inputTokens;
      totalOutput += res.outputTokens;

      const whisperWords = await ensureAssetWhisperTranscript(
        {
          id: item.assetId,
          localPath: item.localPath,
          mediaType: item.mediaType,
          hasAudio: item.hasAudio,
          filename: item.filename,
        },
        waveTempDir,
        true,
        whisperCache,
      );

      const { sceneCount, anyUsable } = await persistScenesForAsset(
        item,
        res.parsed.scenes,
        waveTempDir,
        whisperWords,
      );
      totalScenes += sceneCount;
      assetUsableMap.set(item.assetId, (assetUsableMap.get(item.assetId) ?? false) || anyUsable);

      if ((idx + 1) % 5 === 0 || idx + 1 === entries.length) {
        console.log(
          `[recover-batch] Persisted ${idx + 1}/${entries.length} entries (scenesSoFar=${totalScenes})`,
        );
      }
    }

    const seenAssets = new Set<string>();
    for (const item of seenItems) {
      if (seenAssets.has(item.assetId)) continue;
      seenAssets.add(item.assetId);

      const err = assetErrorMap.get(item.assetId);
      if (err) {
        await db
          .update(assets)
          .set({ status: 'failed', errorMessage: err, updatedAt: new Date() })
          .where(eq(assets.id, item.assetId));
        continue;
      }
      const isUsable = assetUsableMap.get(item.assetId) ?? false;
      const finalStatus = isUsable ? 'indexed' : 'skipped_unusable';
      await db
        .update(assets)
        .set({ status: finalStatus, errorMessage: null, updatedAt: new Date() })
        .where(eq(assets.id, item.assetId));

      state.indexedHashes[item.contentHash] = { assetId: item.assetId, localPath: item.localPath };
      const st = await fs.stat(item.localPath);
      state.knownPaths[item.localPath] = {
        size: st.size,
        mtimeMs: st.mtimeMs,
        contentHash: item.contentHash,
        status: finalStatus,
        assetId: item.assetId,
      };
    }

    await saveState(state);

    await db
      .update(batchJobs)
      .set({
        status: String(job.state),
        actualInputTokens: totalInput,
        actualOutputTokens: totalOutput,
        completedAt: new Date(),
      })
      .where(eq(batchJobs.geminiBatchName, batchName));

    state.activeBatches = state.activeBatches.filter((b) => b.geminiBatchName !== batchName);
    await saveState(state);

    const actualUsd = calculateActualCostUsd(totalInput, totalOutput, totalScenes, 'batch');
    console.log(
      `[recover-batch done] batch=${batchName} assets=${seenAssets.size} scenes=${totalScenes} inputTokens=${totalInput} outputTokens=${totalOutput} actualUsd=$${actualUsd.toFixed(6)}`,
    );
  } finally {
    await removeWaveTempDir(waveTempDir);
    console.log(`[cleanup] Removed local temp dir ${waveTempDir}`);
  }
}

/**
 * Transcribes indexed videos that have no transcript, or with `--redo` every video whose transcript was
 * made with an older recipe. `--dry-run` transcribes and reports but never writes to the database; its
 * finished transcripts are kept on disk and reused by the real run.
 */
async function runTranscribeBackfill(args: ParsedArgs): Promise<void> {
  if (!(await isWhisperAvailable())) {
    throw new Error('whisper-cli or GGML model not available. Check ~/.pixel-media/models/');
  }
  const speechFilter = await isSpeechFilterAvailable();
  if (args.redo && !speechFilter) {
    throw new Error('--redo needs the speech filter, or it would only replace old invented words with new ones.');
  }
  const model = whisperModelLabel(speechFilter);
  const db = getDb();
  const wanted =
    args.files.length > 0
      ? inArray(
          assets.localPath,
          args.files.map((fp) => path.resolve(fp)),
        )
      : sql`${assets.mediaType} = 'video' AND ${assets.status} = 'indexed' AND ${
          args.redo ? sql`${assets.transcriptModel} IS DISTINCT FROM ${model}` : sql`${assets.transcriptWords} IS NULL`
        }`;
  const rows = await db
    .select({
      id: assets.id,
      contentHash: assets.contentHash,
      localPath: assets.localPath,
      mediaRoot: assets.mediaRoot,
      filename: assets.filename,
      is360: assets.is360,
      capturedAt: assets.capturedAt,
      transcriptWords: assets.transcriptWords,
      transcriptModel: assets.transcriptModel,
    })
    .from(assets)
    .where(wanted)
    .orderBy(assets.localPath);
  const targets = args.limit !== null ? rows.slice(0, args.limit) : rows;

  const mode = args.dryRun ? ' (dry run, database untouched)' : '';
  console.log(`[transcribe] Processing ${targets.length} video asset(s) with ${model}${mode}...`);
  if (targets.length === 0) return;

  const stateDir = path.dirname(resolveStatePath(activeConfig));
  const cacheDir = path.join(stateDir, 'transcripts');
  const startedAt = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(stateDir, 'backups', `transcripts-${startedAt}.jsonl`);
  const totals = { videos: 0, failed: 0, wordsBefore: 0, wordsAfter: 0, scenes: 0, cleared: 0, reembedded: 0 };

  let failedInARow = 0;
  const tempDir = await createWaveTempDir(`transcribe-${Date.now()}`);
  try {
    for (let i = 0; i < targets.length; i++) {
      const asset = targets[i]!;
      const label = `[transcribe] ${i + 1}/${targets.length} ${asset.filename}`;
      await assertFreeDisk(tempDir, args.minFreeGb);

      let words = await readCachedTranscript(cacheDir, model, asset.contentHash);
      let seconds = 0;
      if (!words) {
        try {
          const res = await transcribeVideoWithWhisper({ srcPath: asset.localPath, tempDir });
          words = res.words;
          seconds = res.elapsedMs / 1000;
        } catch (err) {
          // Unplugged drive, moved file or a tool failure: leave the stored transcript exactly as it is.
          totals.failed++;
          console.warn(`${label}: skipped, nothing changed (${String(err).slice(0, 200)})`);
          continue;
        }
        await writeCachedTranscript(cacheDir, model, asset.contentHash, words);
      }

      const assetScenes = await db
        .select()
        .from(scenes)
        .where(eq(scenes.assetId, asset.id))
        .orderBy(scenes.sceneIndex);
      const plans = assetScenes.map((sc) => ({ sc, plan: planSceneTranscript(sc, words) }));
      const cleared = plans.filter(({ sc, plan }) => sc.transcript && !plan.transcript).length;
      const reembed = plans.filter(({ plan }) => plan.textChanged).length;

      if (!args.dryRun) {
        try {
          await appendTranscriptBackup(backupFile, {
            assetId: asset.id,
            localPath: asset.localPath,
            transcriptWords: asset.transcriptWords,
            transcriptModel: asset.transcriptModel,
            scenes: assetScenes.map((sc) => ({
              id: sc.id,
              transcript: sc.transcript,
              transcriptWords: sc.transcriptWords,
              hasSpeech: sc.hasSpeech,
              textEmbedding: sc.textEmbedding,
            })),
          });

          const cls = classifyConfiguredPath(asset.mediaRoot, asset.localPath);
          const changed = plans.filter(({ plan }) => plan.changed);
          await forEachLimited(changed, 4, async ({ sc, plan }) => {
            const textEmbedding = plan.textChanged
              ? await embedSceneText(
                  buildSceneEmbeddingText({
                    projectFolder: cls.projectFolder,
                    subFolder: cls.subFolder,
                    filename: asset.filename,
                    is360: asset.is360,
                    capturedAtIso: asset.capturedAt?.toISOString() ?? null,
                    summary: sc.summary,
                    transcript: plan.transcript,
                    subjects: sc.subjects,
                    tags: sc.tags,
                    mood: sc.mood,
                    lighting: sc.lighting,
                  }),
                )
              : undefined;
            await db
              .update(scenes)
              .set({
                transcript: plan.transcript,
                transcriptWords: plan.words,
                hasSpeech: plan.hasSpeech,
                ...(textEmbedding ? { textEmbedding } : {}),
              })
              .where(eq(scenes.id, sc.id));
          });
          // Last, so a video interrupted halfway still counts as not done and is picked up again.
          await db
            .update(assets)
            .set({ transcriptWords: words, transcriptModel: model, updatedAt: new Date() })
            .where(eq(assets.id, asset.id));
          failedInARow = 0;
        } catch (err) {
          // Not marked done, so the next run picks it up again and reuses the finished transcript.
          totals.failed++;
          console.warn(`${label}: not saved, will be retried next run (${String(err).slice(0, 200)})`);
          if (++failedInARow >= 5) throw new Error('Five saves in a row failed. Check the connection, then run again.');
          continue;
        }
      }

      const before = asset.transcriptWords?.length ?? 0;
      totals.videos++;
      totals.wordsBefore += before;
      totals.wordsAfter += words.length;
      totals.scenes += assetScenes.length;
      totals.cleared += cleared;
      totals.reembedded += reembed;
      console.log(
        `${label}: words ${before} -> ${words.length} in ${seconds.toFixed(1)}s | scenes=${assetScenes.length} cleared=${cleared} reembed=${reembed}`,
      );
    }
  } finally {
    await removeWaveTempDir(tempDir);
    console.log(
      `[transcribe] ${args.dryRun ? 'Dry run' : 'Done'}: videos=${totals.videos} skipped=${totals.failed} words ${totals.wordsBefore} -> ${totals.wordsAfter} | scenes=${totals.scenes} cleared=${totals.cleared} reembed=${totals.reembedded}`,
    );
    if (!args.dryRun && totals.videos > 0) console.log(`[transcribe] Backup for undo: ${backupFile}`);
  }
}

/** Puts back every transcript saved in a backup file written by `transcribe`. */
async function runTranscribeRestore(backupFile: string, dryRun: boolean): Promise<void> {
  const entries = await readTranscriptBackup(backupFile);
  const sceneCount = entries.reduce((n, e) => n + e.scenes.length, 0);
  console.log(`[restore] ${entries.length} video(s), ${sceneCount} scene(s) in ${backupFile}`);
  if (dryRun) return;
  const db = getDb();
  // Oldest entry last, so a video saved twice ends up at its original state.
  for (const entry of entries.reverse()) {
    for (const { id, ...saved } of entry.scenes) {
      await db.update(scenes).set(saved).where(eq(scenes.id, id));
    }
    await db
      .update(assets)
      .set({
        transcriptWords: entry.transcriptWords,
        transcriptModel: entry.transcriptModel,
        updatedAt: new Date(),
      })
      .where(eq(assets.id, entry.assetId));
  }
  console.log('[restore] Done.');
}

async function main() {
  activeConfig = await loadLibraryConfig({ cwd: REPO_ROOT });
  activeProfileMarkdown = await loadProfileMarkdown(activeConfig, { cwd: REPO_ROOT });
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'status') {
    await runStatus(args);
  } else if (args.command === 'watch') {
    await runWatch(args);
  } else if (args.command === 'scan' || args.command === 'sync') {
    await runScan(args);
  } else if (args.command === 'transcribe-backfill') {
    await runTranscribeBackfill(args);
  } else if (args.command === 'transcribe-restore') {
    const backupFile = process.argv[3];
    if (!backupFile || backupFile.startsWith('--')) {
      throw new Error('Usage: transcribe-restore <backup.jsonl> [--dry-run]');
    }
    await runTranscribeRestore(path.resolve(backupFile), args.dryRun);
  } else if (args.command === 'recover-batch') {
    const batchName = process.argv[3];
    if (!batchName) {
      throw new Error('Usage: recover-batch <batches/...>');
    }
    await runRecoverBatch(batchName);
  } else {
    throw new Error(
      `Unknown command: ${args.command}. Use scan | sync | transcribe-backfill | transcribe-restore | watch | status | recover-batch.`,
    );
  }
}

main().catch((err) => {
  console.error('[indexer error]', err);
  process.exit(1);
});
