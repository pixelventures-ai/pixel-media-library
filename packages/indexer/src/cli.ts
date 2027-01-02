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
import { arrangePlaces, holdsOther, isGone, isThere, plainReason, rootOf, unreadableKey } from './places.js';
import { probeMediaFile, unreadableProbe, type MediaProbeResult } from './probe.js';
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
  isNoLongerThere,
  isTerminalBatchState,
  submitGeminiBatch,
  uploadProxyToGemini,
  wasNotPaid,
  type BatchRequestEntry,
} from './gemini.js';
import { CAN_LOCK, takeLock, waitForLock } from './lock.js';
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
  discoverMediaFiles,
  MediaRules,
  statMediaFile,
  takenByScan,
  type DiscoveredFile,
  type DiscoveryResult,
} from './walk.js';
import {
  isSpeechFilterAvailable,
  isWhisperAvailable,
  sliceWordsForWindow,
  transcribeVideoWithWhisper,
  whisperModelLabel,
} from './whisper.js';
import {
  countPaidTry,
  fileIsBack,
  isGivenUp,
  isGoneForGood,
  loadState as rawLoadState,
  MAX_PAID_TRIES,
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
/** The media roots of this run, with `--roots` applied. */
let activeRoots: string[] = [];
/** Assets that could not be read in this run. */
const unreadable = new Set<string>();

function classifyConfiguredPath(mediaRoot: string, filePath: string) {
  return classifyPath(mediaRoot, filePath, {
    personalPathSegments: activeConfig.personalPathSegments,
    unwrapRules: activeConfig.unwrapRules,
  });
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
  retryFailed: boolean;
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
    retryFailed: false,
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
    } else if (flag === '--retry-failed') {
      args.retryFailed = true;
    } else if (flag === '--min-free-gb' && next) {
      args.minFreeGb = Number(next);
      i++;
    }
  }
  return args;
}

/** What a run has to say at its end, so that nothing is left out without a word. */
interface RunReport {
  unopened: string[];
  notMedia: DiscoveryResult['notMedia'];
  ignored: DiscoveryResult['ignored'];
  /** Content hashes of files that are not tried again by themselves, because every try costs money. */
  givenUp: Set<string>;
  /** Files whose entry could not even be written. */
  unsaved: string[];
  /** Null until the run has gone through all files. */
  notTaken: number | null;
  notTakenNew: number;
}

function printNotMedia(notMedia: Map<string, number>): void {
  if (notMedia.size === 0) return;
  const kinds = [...notMedia].sort((a, b) => b[1] - a[1]).map(([kind, count]) => `${count} ${kind}`);
  console.log(`Not indexed by this tool: ${kinds.join(', ')}`);
}

function printIgnored(ignored: DiscoveryResult['ignored']): void {
  if (activeConfig.ignoreDirNames.length === 0) return;
  let photos = 0;
  let videos = 0;
  for (const { photo, video } of ignored.values()) {
    photos += photo;
    videos += video;
  }
  const names = [...ignored.keys()].map((name) => `"${name}"`).join(', ');
  console.log(`Left out by your ignoreDirNames: ${photos} photo(s), ${videos} video(s)${names ? ` in ${names}` : ''}`);
}

function printUnopened(unopened: string[]): void {
  if (unopened.length === 0) return;
  console.error(`[error] ${unopened.length} place(s) could not be opened, so nothing in them was looked at:`);
  for (const folder of unopened) console.error(`  ${folder}`);
}

function limitsOf(args: ParsedArgs): string[] {
  return [
    args.includePersonal ? '' : '--business-only',
    args.projects.length > 0 ? `--projects ${args.projects.join(',')}` : '',
    args.pathPrefix ? `--path-prefix ${args.pathPrefix}` : '',
    args.limit !== null ? `--limit ${args.limit}` : '',
    args.reconcileOnly ? '--reconcile-only' : '',
  ].filter(Boolean);
}

function printRunReport(args: ParsedArgs, report: RunReport): void {
  printNotMedia(report.notMedia);
  if (args.files.length === 0) printIgnored(report.ignored);
  const triedAgain = unreadable.size - report.givenUp.size;
  if (triedAgain > 0) {
    console.warn(
      `[scan] ${triedAgain} file(s) could not be read. Each has an entry with the reason and is tried again on the next run.`,
    );
  }
  if (report.givenUp.size > 0) {
    console.warn(
      `[scan] ${report.givenUp.size} file(s) got no description in ${MAX_PAID_TRIES} paid tries and were not tried again. \`pnpm index:sync --retry-failed\` tries them once more.`,
    );
  }
  const limits = limitsOf(args);
  if (limits.length > 0 && report.notTaken !== null) {
    console.log(
      `[scan] Limited run (${limits.join(', ')}): ${report.notTaken} file(s) on disk were not taken, ${report.notTakenNew} of them not in the index yet.`,
    );
  }
  if (report.unsaved.length > 0) {
    console.error(`[error] ${report.unsaved.length} file(s) failed and could not be noted in the index:`);
    for (const file of report.unsaved) console.error(`  ${file}`);
  }
  printUnopened(report.unopened);
}

function findMatchingRoot(filePath: string, roots: string[]): string {
  return rootOf(filePath, roots) ?? path.dirname(path.resolve(filePath));
}

/** True for a file with at least one described scene, so not only the note that it could not be read. */
const isDescribed = sql<boolean>`EXISTS (
  SELECT 1 FROM scenes s
  WHERE s.asset_id = "assets"."id"
    AND NOT (s.text_embedding IS NULL AND s.visual_embedding IS NULL AND s.keyframe_r2_key = '')
)`;

/** Makes the local notes say what the index says, without saving them. Files that are not in it are looked at again. */
async function syncHashCacheFromDb(state: LocalIndexerState): Promise<void> {
  const db = getDb();
  const rows = await db
    .select({
      ...placedColumns,
      status: assets.status,
    })
    .from(assets);

  state.indexedHashes = {};
  for (const row of rows) {
    if ((row.status === 'indexed' || row.status === 'skipped_unusable') && row.isDescribed) {
      state.indexedHashes[row.contentHash] = {
        assetId: row.id,
        localPath: row.localPath,
        otherPaths: row.otherPaths,
      };
    }
  }
  for (const [knownPath, known] of Object.entries(state.knownPaths)) {
    if (!state.indexedHashes[known.contentHash]) delete state.knownPaths[knownPath];
  }
  state.lastSyncAt = new Date().toISOString();
  console.log(`[sync-db] Loaded ${Object.keys(state.indexedHashes).length} indexed hashes from Neon.`);
}

/** Where a file is, as stored with its entry. One place in a business folder makes the whole file business. */
function placeFields(main: string, mainRoot: string, others: string[]) {
  const cls = classifyConfiguredPath(mainRoot, main);
  const isBusiness =
    cls.collection === 'business' ||
    others.some(
      (p) => classifyConfiguredPath(rootOf(p, activeRoots) ?? path.parse(p).root, p).collection === 'business',
    );
  return {
    localPath: main,
    mediaRoot: mainRoot,
    relativePath: cls.relativePath,
    projectFolder: cls.projectFolder,
    collection: isBusiness ? ('business' as const) : ('personal' as const),
    filename: path.basename(main),
    otherPaths: others,
  };
}

const placedColumns = {
  id: assets.id,
  contentHash: assets.contentHash,
  localPath: assets.localPath,
  mediaRoot: assets.mediaRoot,
  otherPaths: assets.otherPaths,
  isDescribed,
};

/** A file in the index and where it is. */
interface PlacedAsset {
  id: string;
  contentHash: string;
  localPath: string;
  mediaRoot: string;
  otherPaths: string[];
  isDescribed: boolean;
}

async function loadPlaced(contentHash: string): Promise<PlacedAsset | null> {
  const [row] = await getDb().select(placedColumns).from(assets).where(eq(assets.contentHash, contentHash)).limit(1);
  return row ?? null;
}

async function savePlaces(asset: PlacedAsset, main: string, others: string[], state: LocalIndexerState): Promise<void> {
  const mainRoot = main === asset.localPath ? asset.mediaRoot : findMatchingRoot(main, activeRoots);
  await getDb()
    .update(assets)
    .set({ ...placeFields(main, mainRoot, others), updatedAt: new Date() })
    .where(eq(assets.id, asset.id));
  for (const p of [asset.localPath, ...asset.otherPaths]) {
    if (p !== main && !others.includes(p)) delete state.knownPaths[p];
  }
  if (state.indexedHashes[asset.contentHash]) {
    state.indexedHashes[asset.contentHash] = { assetId: asset.id, localPath: main, otherPaths: others };
  }
}

/** Looks where a file in the index still is, adds the place just `found`, and stores what changed. */
async function updatePlaces(
  asset: PlacedAsset,
  found: string | null,
  state: LocalIndexerState,
  dryRun = false,
): Promise<{ main: string; allGone: boolean }> {
  const before = [asset.localPath, ...asset.otherPaths];
  const candidates = before.filter((p) => !holdsOther(state.knownPaths, p, asset.contentHash));
  if (found) candidates.push(found);
  if (candidates.length === 0) return { main: asset.localPath, allGone: true };
  const { main, others, allGone } = await arrangePlaces(candidates, activeRoots);
  if (allGone) return { main, allGone };
  if (main !== asset.localPath) {
    console.log(`[sync] ${dryRun ? 'Would move' : 'Moved'} ($0): ${asset.localPath} -> ${main}`);
  } else if (found && !before.includes(found)) {
    console.log(`[sync] ${dryRun ? 'Would note' : 'Noted'} another place ($0): ${found} (also ${main})`);
  }
  if (!dryRun && [main, ...others].join('\n') !== before.join('\n')) await savePlaces(asset, main, others, state);
  return { main, allGone };
}

/**
 * The file at this path holds something else now. Its old entry moves on to another place of the old content,
 * or goes when all it said was "could not be read". A described file without another place counts as deleted from
 * the next sync on, with the same waiting time.
 */
async function releasePath(filePath: string, oldHash: string, state: LocalIndexerState): Promise<void> {
  const old = await loadPlaced(oldHash);
  if (!old || ![old.localPath, ...old.otherPaths].includes(filePath)) return;
  const rest = [old.localPath, ...old.otherPaths].filter((p) => p !== filePath);
  if (rest.length > 0) {
    const { main, others } = await arrangePlaces(rest, activeRoots);
    await savePlaces(old, main, others, state);
  } else if (!old.isDescribed) {
    await getDb().delete(assets).where(eq(assets.id, old.id));
  }
}

/** `probe` is null when the file could not be read, `copies` are more places of the same content. */
async function upsertAssetRow(
  disc: DiscoveredFile,
  hash: string,
  probe: MediaProbeResult | null,
  status: 'discovered' | 'proxied' | 'batch_submitted' | 'indexed' | 'skipped_unusable' | 'failed',
  copies: string[] = [],
) {
  const db = getDb();
  const known = await loadPlaced(hash);
  const { main, others } = await arrangePlaces(
    [...(known ? [known.localPath, ...known.otherPaths] : []), disc.filePath, ...copies],
    activeRoots,
  );
  const mainRoot =
    main === known?.localPath
      ? known.mediaRoot
      : main === disc.filePath
        ? disc.mediaRoot
        : findMatchingRoot(main, activeRoots);
  const place = placeFields(main, mainRoot, others);
  const { videoStreams: _streams, hasAudio: _audio, ...metadata } = probe ?? unreadableProbe(disc);
  const [row] = await db
    .insert(assets)
    .values({
      contentHash: hash,
      ...place,
      ...metadata,
      status,
      indexedModel: GEMINI_ANALYSIS_MODEL,
      embeddingModel: GEMINI_EMBEDDING_MODEL,
    })
    .onConflictDoUpdate({
      target: assets.contentHash,
      set: { ...place, ...(probe ? metadata : {}), updatedAt: new Date() },
    })
    .returning({ id: assets.id, status: assets.status });

  return { row: row!, cls: classifyConfiguredPath(mainRoot, main) };
}

/**
 * Notes why a file could not be read. A file without any described scene gets one scene that says so, which is
 * what search finds. `persistScenesForAsset` writes over it once the file works.
 */
async function markUnreadable(assetId: string, reason: string): Promise<void> {
  const db = getDb();
  unreadable.add(assetId);
  await db
    .update(assets)
    .set({ status: 'failed', errorMessage: reason, updatedAt: new Date() })
    .where(eq(assets.id, assetId));
  const [asset] = await db
    .select({ ...placedColumns, projectFolder: assets.projectFolder })
    .from(assets)
    .where(eq(assets.id, assetId))
    .limit(1);
  if (!asset || asset.isDescribed) return;

  const folder = asset.projectFolder === '<root>' ? path.basename(asset.mediaRoot) : asset.projectFolder;
  const summary = `Could not be read: ${reason}. ${path.basename(asset.localPath)} in ${folder}`;
  // Full-text search takes "IMG_1.jpg" as one word, so the name without extension and every folder go in too.
  const words = [asset.localPath, ...asset.otherPaths].flatMap((p) => {
    const rel = path.relative(rootOf(p, activeRoots) ?? path.dirname(path.dirname(p)), p);
    return [path.basename(p), path.parse(p).name, ...rel.split(path.sep).slice(0, -1)];
  });
  const note = { summary, subjects: [...new Set(words)], isUsable: false, keyframeR2Key: '' };
  await db
    .insert(scenes)
    .values({ assetId, sceneIndex: 0, ...note })
    .onConflictDoUpdate({ target: [scenes.assetId, scenes.sceneIndex], set: note });
}

async function recordUnreadable(
  disc: DiscoveredFile,
  hash: string,
  probe: MediaProbeResult | null,
  reason: string,
  state: LocalIndexerState,
): Promise<void> {
  const { row } = await upsertAssetRow(disc, hash, probe, 'failed');
  await markUnreadable(row.id, reason);
  state.knownPaths[disc.filePath] = {
    size: disc.size,
    mtimeMs: disc.mtimeMs,
    contentHash: hash,
    status: 'failed',
    assetId: row.id,
  };
}

/** Every file that is not fully described, by each of its places. Files in a running batch are left alone. */
async function loadUnfinished(
  state: LocalIndexerState,
): Promise<Map<string, { contentHash: string; reason: string | null }>> {
  const inBatch = new Set(state.activeBatches.flatMap((b) => b.waveItems.map((w) => w.assetId)));
  const rows = await getDb()
    .select({ ...placedColumns, reason: assets.errorMessage })
    .from(assets)
    .where(sql`${assets.status} = 'failed' OR NOT ${isDescribed}`);
  const byPath = new Map<string, { contentHash: string; reason: string | null }>();
  for (const row of rows) {
    if (inBatch.has(row.id)) continue;
    for (const place of [row.localPath, ...row.otherPaths]) byPath.set(place, row);
  }
  return byPath;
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
  if (state.paidTries) delete state.paidTries[asset.contentHash];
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

/** One file is at fault, so the run goes on with the others. */
class UnreadableFileError extends Error {}

/** An unplugged drive is not the fault of its files: the run stops, and nothing is noted about them. */
async function assertDriveThere(mediaRoot: string): Promise<void> {
  if (await isThere(mediaRoot)) return;
  throw new Error(`${mediaRoot} is no longer there (unplugged?). Stopped. Run again once it is back.`);
}

/** Stores the scenes of one result. Returns null, with the reason in `errors`, when the file itself is at fault. */
async function persistOrNote(
  item: ActiveBatchWaveItem,
  errors: Map<string, string>,
  scenesList: Parameters<typeof persistScenesForAsset>[1],
  waveTempDir: string,
  words: TranscriptWord[] | null,
): Promise<{ sceneCount: number; anyUsable: boolean } | null> {
  try {
    return await persistScenesForAsset(item, scenesList, waveTempDir, words);
  } catch (err) {
    if (!(err instanceof UnreadableFileError)) throw err;
    errors.set(item.assetId, err.message);
    return null;
  }
}

/** Writes how each file of a wave ended, in the index and in the local notes. */
async function finishAssets(
  items: ActiveBatchWaveItem[],
  usable: Map<string, boolean>,
  errors: Map<string, string>,
  state: LocalIndexerState,
): Promise<void> {
  const db = getDb();
  for (const item of new Map(items.map((i) => [i.assetId, i])).values()) {
    const err = errors.get(item.assetId);
    const finalStatus = err ? 'failed' : usable.get(item.assetId) ? 'indexed' : 'skipped_unusable';
    if (err) {
      console.warn(`[warn] ${item.filename}: ${err}`);
      await markUnreadable(item.assetId, err);
    } else {
      const [row] = await db
        .update(assets)
        .set({ status: finalStatus, errorMessage: null, updatedAt: new Date() })
        .where(eq(assets.id, item.assetId))
        .returning({ localPath: assets.localPath, otherPaths: assets.otherPaths });
      unreadable.delete(item.assetId);
      if (state.paidTries) delete state.paidTries[item.contentHash];
      state.indexedHashes[item.contentHash] = {
        assetId: item.assetId,
        localPath: row?.localPath ?? item.localPath,
        otherPaths: row?.otherPaths ?? [],
      };
    }
    // Moved in the meantime: the next scan knows it by its content.
    const st = await fs.stat(item.localPath).catch(() => null);
    if (!st) continue;
    state.knownPaths[item.localPath] = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      contentHash: item.contentHash,
      status: finalStatus,
      assetId: item.assetId,
    };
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
    }).catch(async (err) => {
      await assertDriveThere(item.mediaRoot);
      if (!(await isThere(item.localPath))) throw new UnreadableFileError('it was moved or deleted while it was being read');
      throw new UnreadableFileError(`no picture could be taken from it (${plainReason(err)})`);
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
  // A batch that is no longer there, as after some days with the Mac off, has failed. It must not block every run.
  const expired = { name: batchRec.geminiBatchName, state: JobState.JOB_STATE_EXPIRED };
  let job: Awaited<ReturnType<typeof getGeminiBatchStatus>> = await getGeminiBatchStatus(
    batchRec.geminiBatchName,
  ).catch((err) => {
    if (!isNoLongerThere(err)) throw err;
    return expired;
  });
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

    const failBatch = async (jobState: string, errMsg: string): Promise<never> => {
      shouldRemoveFromActive = true;
      await db
        .update(batchJobs)
        .set({ status: jobState, completedAt: new Date() })
        .where(eq(batchJobs.geminiBatchName, batchRec.geminiBatchName));
      const reason = `no description came back (${plainReason(errMsg)})`;
      await finishAssets(
        batchRec.waveItems,
        new Map(),
        new Map(batchRec.waveItems.map((w) => [w.assetId, reason])),
        state,
      );
      throw new Error(`Batch failed: ${errMsg}`);
    };
    const resultFile = job.state === JobState.JOB_STATE_SUCCEEDED ? job.dest?.fileName : undefined;
    if (!resultFile) {
      return await failBatch(String(job.state), job.error?.message ?? `Batch ended in state ${job.state}`);
    }

    const entries = await downloadAndParseBatchResults(resultFile, batchRec.waveTempDir).catch((err) => {
      if (!isNoLongerThere(err)) throw err;
      return failBatch('RESULT_GONE', 'its result is no longer there');
    });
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
        assetErrorMap.set(item.assetId, `no description came back (${plainReason(res?.error ?? 'missing in the batch')})`);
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

      const saved = await persistOrNote(item, assetErrorMap, res.parsed.scenes, batchRec.waveTempDir, whisperWords);
      if (!saved) continue;
      totalScenes += saved.sceneCount;
      assetUsableMap.set(item.assetId, (assetUsableMap.get(item.assetId) ?? false) || saved.anyUsable);
    }

    await finishAssets(batchRec.waveItems, assetUsableMap, assetErrorMap, state);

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

/** Scans and indexes, then says what was left out. False when something could not be opened or noted. */
async function runScan(args: ParsedArgs): Promise<boolean> {
  const report: RunReport = {
    unopened: [],
    notMedia: new Map(),
    ignored: new Map(),
    givenUp: new Set(),
    unsaved: [],
    notTaken: null,
    notTakenNew: 0,
  };
  unreadable.clear();
  try {
    await scanAndIndex(args, report);
  } finally {
    printRunReport(args, report);
  }
  return report.unopened.length + report.unsaved.length === 0;
}

async function scanAndIndex(args: ParsedArgs, report: RunReport): Promise<void> {
  const state = await loadState();
  if (args.syncDb) {
    await syncHashCacheFromDb(state);
    if (!args.dryRun) await saveState(state);
  }

  // A preview only reads. Finishing a batch uploads pictures and costs money, and saving the notes could undo what
  // a watcher has just written there.
  const inOpenBatch = new Set<string>();
  if (args.dryRun && state.activeBatches.length > 0) {
    for (const item of state.activeBatches.flatMap((b) => b.waveItems)) inOpenBatch.add(item.contentHash);
    console.log(
      `[dry-run] Left alone: ${state.activeBatches.length} unfinished batch(es) with ${inOpenBatch.size} file(s). They are not in this estimate. The next scan or sync without --dry-run finishes them.`,
    );
  }

  // First finish any pending active batches tracked locally
  for (const active of args.dryRun ? [] : [...state.activeBatches]) {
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
    for (const fp of args.files.map((f) => path.resolve(f))) {
      if (!getMediaType(fp)) {
        report.notMedia.set(fp, 1);
        continue;
      }
      const found = await statMediaFile(fp, findMatchingRoot(fp, args.roots));
      if (found) discovered.push(found);
      else report.unopened.push(fp);
    }
  } else {
    // Discover ALL files across mounted roots (both business & personal) BEFORE filtering
    // so cross-collection moves and deletions are always reconciled accurately.
    const disc = await discoverMediaFiles(args.roots, activeConfig.ignoreDirNames);
    discovered = disc.files;
    mountedRoots = disc.mountedRoots;
    rootFileCounts = disc.rootFileCounts;
    report.unopened = disc.unopened;
    report.notMedia = disc.notMedia;
    report.ignored = disc.ignored;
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
  let skippedCount = 0;
  let copyCount = 0;
  let movedCount = 0;
  let deletedCount = 0;
  const pending: Array<{ disc: DiscoveredFile; hash: string; probe: MediaProbeResult; copies: string[] }> = [];
  const pendingByHash = new Map<string, (typeof pending)[number]>();

  // Entries without a full description do not count as done, whatever the local notes say.
  const unfinished: Awaited<ReturnType<typeof loadUnfinished>> = args.dryRun ? new Map() : await loadUnfinished(state);
  const reasons = new Map<string, string | null>();
  for (const { contentHash, reason } of unfinished.values()) {
    delete state.indexedHashes[contentHash];
    reasons.set(contentHash, reason);
  }

  const isWanted = (cls: ReturnType<typeof classifyConfiguredPath>): boolean => {
    if (!args.includePersonal && cls.collection !== 'business') return false;
    if (projectSet && !projectSet.has(cls.projectFolder.toLowerCase())) return false;
    if (!args.pathPrefix) return true;
    const relLower = cls.relativePath.toLowerCase();
    return relLower === args.pathPrefix || relLower.startsWith(`${args.pathPrefix}/`);
  };
  const inIndex = placesInState(state);
  let notTaken = 0;
  const leaveOut = (disc: DiscoveredFile) => {
    notTaken++;
    if (!isInIndex(inIndex, disc)) report.notTakenNew++;
  };

  // Called when the new entry is written, never before: a run that stops early leaves no gap.
  const releaseOldContent = async (hash: string, paths: string[]) => {
    for (const p of paths) {
      const oldHash = unfinished.get(p)?.contentHash ?? inIndex.get(p)?.contentHash;
      if (oldHash && oldHash !== hash) await releasePath(p, oldHash, state);
    }
  };

  for (const disc of discovered) {
    const clsFast = classifyConfiguredPath(disc.mediaRoot, disc.filePath);
    // During targeted/business-only scans (not full reconcile), skip personal & out-of-prefix files BEFORE hashing
    if (!doFullReconcile && args.files.length === 0 && !isWanted(clsFast)) {
      leaveOut(disc);
      continue;
    }

    const known = state.knownPaths[disc.filePath];
    const isUnchanged =
      known &&
      known.size === disc.size &&
      Math.abs(known.mtimeMs - disc.mtimeMs) < 1 &&
      (known.status === 'indexed' || known.status === 'skipped_unusable') &&
      !unfinished.has(disc.filePath);

    let hash: string;
    let readError: unknown = disc.error ?? (disc.size === 0 ? 'the file is empty' : null);
    if (isUnchanged) {
      hash = known.contentHash;
    } else {
      hash = unreadableKey(disc.filePath);
      try {
        if (!readError) hash = (await computeContentHash(disc.filePath, disc.size)).hash;
      } catch (err) {
        await assertDriveThere(disc.mediaRoot);
        if (!(await isThere(disc.filePath))) continue; // Removed since the folder was listed
        readError = err;
      }
    }
    presentHashes.add(hash);

    const existing = state.indexedHashes[hash];
    if (existing) {
      // Already described: this is its main place, one more place, or where it moved to. $0.
      const isMain = existing.localPath === disc.filePath;
      const isKnownCopy =
        existing.otherPaths?.includes(disc.filePath) && !(await isGone(existing.localPath, activeRoots));
      let main: string | null = existing.localPath;
      if (!isMain && !isKnownCopy) {
        const asset = args.dryRun
          ? { id: existing.assetId, contentHash: hash, mediaRoot: '', otherPaths: [], isDescribed: true, ...existing }
          : await loadPlaced(hash);
        main = asset && (await updatePlaces(asset, disc.filePath, state, args.dryRun)).main;
      }
      if (main) {
        if (!args.dryRun) {
          await releaseOldContent(hash, [disc.filePath]);
          state.knownPaths[disc.filePath] = {
            size: disc.size,
            mtimeMs: disc.mtimeMs,
            contentHash: hash,
            status: 'indexed',
            assetId: existing.assetId,
          };
        }
        if (main !== existing.localPath) {
          movedCount++;
        } else {
          skippedCount++;
          if (!isMain) copyCount++;
        }
        continue;
      }
      delete state.indexedHashes[hash]; // The index has no such file any more: take it as new
    } else if (isUnchanged) {
      skippedCount++;
      continue;
    }

    if (args.reconcileOnly || !isWanted(clsFast)) {
      leaveOut(disc);
      continue;
    }
    if (inOpenBatch.has(hash)) continue;
    const samePending = pendingByHash.get(hash);
    if (samePending) {
      samePending.copies.push(disc.filePath);
      copyCount++;
      continue;
    }
    if (args.limit !== null && pending.length >= args.limit) {
      leaveOut(disc);
      continue;
    }

    let probe: MediaProbeResult | null = null;
    try {
      if (!readError) probe = await probeMediaFile(disc.filePath);
      if (probe?.mediaType === 'video' && probe.videoStreams === 0) readError = 'there is no picture track in this video';
    } catch (err) {
      const { code, syscall } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT' && syscall?.startsWith('spawn')) {
        throw new Error('ffprobe was not found. Install FFmpeg, then run again.');
      }
      await assertDriveThere(disc.mediaRoot);
      readError = err;
    }
    if (readError || !probe) {
      const reason = plainReason(readError);
      console.warn(`[warn] ${args.dryRun ? 'Would note as unreadable' : 'Could not be read'}: ${disc.filePath} (${reason})`);
      if (!args.dryRun) {
        await recordUnreadable(disc, hash, probe, reason, state);
        await releaseOldContent(hash, [disc.filePath]);
      }
      continue;
    }

    if (isGivenUp(state, hash) && !args.retryFailed) {
      report.givenUp.add(hash);
      if (!args.dryRun) {
        await recordUnreadable(disc, hash, probe, reasons.get(hash) ?? 'no description came back', state);
        await releaseOldContent(hash, [disc.filePath]);
      }
      continue;
    }

    const item = { disc, hash, probe, copies: [] };
    pendingByHash.set(hash, item);
    pending.push(item);
  }
  report.notTaken = notTaken;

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
        .select({ ...placedColumns, filename: assets.filename })
        .from(assets)
        .where(eq(assets.mediaRoot, root));

      const missingCandidates = [];
      for (const a of dbRootAssets) {
        // Lets go of copies that are gone, and makes one the main place when that is gone.
        const places = a.otherPaths.length > 0 ? await updatePlaces(a, null, state, args.dryRun) : null;
        if (places && places.main !== a.localPath) movedCount++;
        // A file that is still on disk (e.g. in an ignored or locked folder) is never deleted!
        const isStillThere =
          presentHashes.has(a.contentHash) ||
          (places
            ? !places.allGone
            : !holdsOther(state.knownPaths, a.localPath, a.contentHash) && (await isThere(a.localPath)));
        if (isStillThere) {
          fileIsBack(state, a.localPath);
          fileIsBack(state, a.contentHash);
        } else {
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
        // The path of an overwritten file is in use, so its clock runs under its content.
        const isOverwritten = holdsOther(state.knownPaths, missing.localPath, missing.contentHash);
        const clock = isOverwritten ? missing.contentHash : missing.localPath;
        if (!isGoneForGood(noted, clock)) {
          held++;
          continue;
        }
        if (args.dryRun) {
          console.log(`[dry-run] Would delete missing asset: ${missing.localPath}`);
        } else {
          await deleteAssetCompletely(missing, state);
          fileIsBack(state, clock);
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
    `[scan] skipped=${skippedCount} copies=${copyCount} moved=${movedCount} deleted=${deletedCount} unreadable=${unreadable.size} queued=${pending.length}`,
  );

  if (args.reconcileOnly || pending.length === 0) {
    if (!args.dryRun) await saveState(state);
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

  /**
   * Makes a call that costs money for these files. The try is counted before, so a crash right after cannot
   * lead to paying for the same file again and again.
   */
  const pay = async <T>(items: ActiveBatchWaveItem[], call: () => Promise<T>): Promise<T> => {
    const hashes = items.map((i) => i.contentHash);
    countPaidTry(state, hashes, 1);
    await saveState(state);
    try {
      return await call();
    } catch (err) {
      if (wasNotPaid(err)) {
        countPaidTry(state, hashes, -1);
        await saveState(state);
      }
      throw err;
    }
  };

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
        const usable = new Map<string, boolean>();
        const errors = new Map<string, string>();
        for (const [i, item] of waveItems.entries()) {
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
          // All parts of a long video are one try.
          const isFirstPart = waveItems[i - 1]?.assetId !== item.assetId;
          const res = await pay(isFirstPart ? [item] : [], () =>
            analyzeRealtime(item.uploadedFileUri, item.uploadedMimeType, prompt),
          ).catch((err) => {
            errors.set(item.assetId, `no description came back (${plainReason(err)})`);
            return null;
          });
          if (res) {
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
            const saved = await persistOrNote(item, errors, res.parsed.scenes, waveTempDir, whisperWords);
            totalScenes += saved?.sceneCount ?? 0;
            usable.set(item.assetId, (usable.get(item.assetId) ?? false) || Boolean(saved?.anyUsable));
          }
          // The parts of a long video follow each other, so this was its last one.
          if (waveItems[i + 1]?.assetId !== item.assetId) await finishAssets([item], usable, errors, state);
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

    const submitted = await submitGeminiBatch(entries, waveTempDir, waveId, (call) => pay(waveItems, call));
    console.log(
      `[batch] Submitted ${submitted.batchName} (${waveItems.length} item(s), ${(waveProxyBytes / 1e6).toFixed(1)} MB, est=$${waveEst.totalUsd.toFixed(4)})`,
    );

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
    // First of all, or a failure below would lose what was just paid for.
    state.activeBatches.push(record);
    await saveState(state);
    await getDb()
      .insert(batchJobs)
      .values({
        geminiBatchName: submitted.batchName,
        assetIds: [...new Set(waveItems.map((w) => w.assetId))],
        status: submitted.state,
        estimatedCostUsd: waveEst.totalUsd.toFixed(6),
      });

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
      const assetItems: ActiveBatchWaveItem[] = [];
      const assetLocalFiles: string[] = [];
      let assetBytes = 0;

      try {
        console.log(
          `[proxy] ${idx + 1}/${pending.length} ${path.basename(item.disc.filePath)} (${item.probe.mediaType}${item.probe.is360 ? ' 360' : ''}${item.probe.durationSec ? `, ${Math.round(item.probe.durationSec)}s` : ''})`,
        );
        const { row, cls } = await upsertAssetRow(item.disc, item.hash, item.probe, 'proxied', item.copies);
        const assetId = row.id;
        await releaseOldContent(item.hash, [item.disc.filePath, ...item.copies]);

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
        await assertDriveThere(item.disc.mediaRoot);
        try {
          await recordUnreadable(item.disc, item.hash, item.probe, plainReason(err), state);
        } catch (saveErr) {
          console.warn(`[warn] Could not note this in the index: ${String(saveErr)}`);
          report.unsaved.push(item.disc.filePath);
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
    `[scan] Complete. totalScenes=${totalWaveScenes} totalIn=${totalWaveInput} totalOut=${totalWaveOutput} totalActualUsd=$${totalWaveUsd.toFixed(6)} failedAssets=${failedAssetsCount}`,
  );
}

type PlaceInIndex = { contentHash: string; size: number | null; isUnreadable: boolean };

/** Every path the local notes have in the index. */
function placesInState(state: LocalIndexerState): Map<string, PlaceInIndex> {
  const places = new Map<string, PlaceInIndex>();
  for (const [contentHash, entry] of Object.entries(state.indexedHashes)) {
    for (const p of [entry.localPath, ...(entry.otherPaths ?? [])]) {
      places.set(p, { contentHash, size: null, isUnreadable: false });
    }
  }
  for (const [p, known] of Object.entries(state.knownPaths)) {
    places.set(p, { contentHash: known.contentHash, size: known.size, isUnreadable: known.status === 'failed' });
  }
  return places;
}

async function placesInDb(): Promise<Map<string, PlaceInIndex>> {
  const rows = await getDb()
    .select({
      contentHash: assets.contentHash,
      localPath: assets.localPath,
      otherPaths: assets.otherPaths,
      size: assets.fileSizeBytes,
      status: assets.status,
    })
    .from(assets)
    .where(sql`EXISTS (SELECT 1 FROM scenes s WHERE s.asset_id = ${assets.id})`);
  return new Map(
    rows.flatMap((row) =>
      [row.localPath, ...row.otherPaths].map((p) => [
        p,
        { contentHash: row.contentHash, size: row.size, isUnreadable: row.status === 'failed' },
      ]),
    ),
  );
}

/** False for a new file, and for one that was replaced by something of another size. */
function isInIndex(places: Map<string, PlaceInIndex>, disc: DiscoveredFile): boolean {
  const place = places.get(disc.filePath);
  return place !== undefined && (place.size === null || place.size === disc.size);
}

function printNotInIndex(files: DiscoveredFile[], places: Map<string, PlaceInIndex>, state: LocalIndexerState): void {
  const missing = files.filter((f) => !isInIndex(places, f));
  const personal = missing.filter(
    (f) => classifyConfiguredPath(f.mediaRoot, f.filePath).collection === 'personal',
  ).length;
  console.log(
    `Not in the index yet: ${missing.length} (business=${missing.length - personal}, personal=${personal})`,
  );
  const failed = files.filter((f) => isInIndex(places, f) && places.get(f.filePath)!.isUnreadable);
  console.log(`In the index, but could not be read: ${failed.length}`);
  const givenUp = failed.filter((f) => isGivenUp(state, places.get(f.filePath)!.contentHash)).length;
  console.log(`Not tried again after ${MAX_PAID_TRIES} paid tries: ${givenUp} (\`pnpm index:sync --retry-failed\` tries them)`);
}

async function runStatus(args: ParsedArgs): Promise<boolean> {
  const state = await loadState();
  const { files, unopened, notMedia, ignored } = await discoverMediaFiles(args.roots, activeConfig.ignoreDirNames);
  const personal = files.filter(
    (f) => classifyConfiguredPath(f.mediaRoot, f.filePath).collection === 'personal',
  ).length;
  console.log(`Media roots: ${args.roots.join(', ')}`);
  console.log(`Discovered: ${files.length} (business=${files.length - personal}, personal=${personal})`);
  printNotInIndex(files, args.checkDb ? await placesInDb() : placesInState(state), state);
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
  printNotMedia(notMedia);
  printIgnored(ignored);
  printUnopened(unopened);
  return unopened.length === 0;
}

/** How long the watcher waits for more files before it starts. Shorter in tests. */
const WATCH_DELAY_MS = Number(process.env.PIXEL_MEDIA_WATCH_DELAY_MS) || 120_000;

async function runWatch(watchArgs: ParsedArgs): Promise<void> {
  const args = { ...watchArgs, retryFailed: false }; // Only a person asks for more paid tries
  console.log(`[watch] Starting incremental watcher on: ${args.roots.join(', ')}`);
  console.log('[watch] Zero idle Neon polling enabled (tracks adds, moves, and deletes).');

  /** The watcher takes turns with runs by hand: it waits for them, however long they take, and then goes on. */
  const takeTurn = () =>
    waitForLock(resolveStatePath(activeConfig), 'watch', (heldBy) =>
      console.log(`[watch] ${atWork(heldBy)} The watcher goes on when it has finished.`),
    );

  const addedQueue = new Set<string>();
  const unlinkedQueue = new Set<string>();
  let debounceTimer: NodeJS.Timeout | null = null;
  let running = false;

  const scheduleFlush = (delayMs = WATCH_DELAY_MS) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void flush();
    }, delayMs);
  };

  const finishRun = (delayMs?: number) => {
    running = false;
    // Files that arrived in the meantime, or that a failed run gave back
    if (addedQueue.size > 0 || unlinkedQueue.size > 0) scheduleFlush(delayMs);
  };

  const flush = async () => {
    if (running || (addedQueue.size === 0 && unlinkedQueue.size === 0)) return;
    running = true;
    let nextDelayMs: number | undefined;
    let addedFiles: string[] = [];
    let unlinkedFiles: string[] = [];
    let release = () => {};

    try {
      release = await takeTurn();
      addedFiles = takenByScan([...addedQueue], args.roots, activeConfig.ignoreDirNames);
      unlinkedFiles = [...unlinkedQueue];
      addedQueue.clear();
      unlinkedQueue.clear();

      // 1. Process added files FIRST so moved/renamed files match by contentHash at $0!
      if (addedFiles.length > 0) {
        const isComplete = await runScan({
          ...args,
          command: 'scan',
          files: addedFiles,
          mode: 'batch',
        });
        if (!isComplete) throw new Error('Not every file could be taken.');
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
          const entry = state.indexedHashes[known.contentHash];
          const isCopy = entry?.otherPaths?.includes(resolved);
          if (entry && entry.localPath !== resolved && !isCopy) continue; // Moved to a new path!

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

          stateChanged = true;
          if (entry?.otherPaths?.length) {
            const asset = await loadPlaced(known.contentHash);
            if (asset && !(await updatePlaces(asset, null, state)).allGone) continue; // Still in another place
          }
          isGoneForGood(state, resolved);
          console.log(`[watch] ${path.basename(resolved)} is gone. Its analysis is kept for ${MISSING_HOLD_DAYS} days.`);
        }
        if (stateChanged) await saveState(state);
      }
    } catch (err) {
      console.error('[watch] Sync error:', err);
      // Nothing is dropped: take the files again, later so a lasting error does not keep the database awake.
      for (const added of addedFiles) if (await isThere(added)) addedQueue.add(added);
      for (const unlinked of unlinkedFiles) if (!(await isThere(unlinked))) unlinkedQueue.add(unlinked);
      nextDelayMs = WATCH_DELAY_MS * 15;
    } finally {
      release();
      finishRun(nextDelayMs);
    }
  };

  /** Tries the files that could not be read again, and says what the index does not have yet. One database query. */
  const checkAtStart = async () => {
    running = true;
    let release = () => {};
    try {
      release = await takeTurn();
      const { files, unopened } = await discoverMediaFiles(args.roots, activeConfig.ignoreDirNames);
      const state = await loadState();
      const unfinished = await loadUnfinished(state);
      const again = files
        .map((f) => f.filePath)
        .filter((p) => unfinished.has(p) && !isGivenUp(state, unfinished.get(p)!.contentHash));
      if (again.length > 0) {
        console.log(`[watch] Trying ${again.length} file(s) again that could not be read before.`);
        await runScan({ ...args, command: 'scan', files: again, mode: 'batch' });
      }
      const after = await loadState();
      printNotInIndex(files, placesInState(after), after);
      console.log('[watch] `pnpm index:sync` takes files that came while the watcher was off.');
      printUnopened(unopened);
    } catch (err) {
      console.error('[watch] Check at start failed:', err);
    } finally {
      release();
      finishRun();
      console.log('[watch] Ready.');
    }
  };

  // The same rules as the scan. The watcher keeps every file it watches open, and macOS allows a limited number,
  // so it watches nothing that a scan would leave out.
  const watchedRoots = new Set(args.roots.map((root) => path.resolve(root)));
  let rules = new MediaRules(args.roots);
  let rulesReadAt = Date.now();
  const isLeftOut = (filePath: string): boolean => {
    if (Date.now() - rulesReadAt > 10_000) {
      rules = new MediaRules(args.roots);
      rulesReadAt = Date.now();
    }
    return shouldIgnoreFile(path.basename(filePath)) || rules.whyLeftOut(filePath) !== null;
  };
  const watcher = chokidar.watch(args.roots, {
    ignoreInitial: true,
    followSymlinks: false,
    ignorePermissionErrors: true, // or a locked file would be passed over without an entry
    awaitWriteFinish: { stabilityThreshold: 5000, pollInterval: 1000 },
    ignored: (filePath, stats) => {
      if (watchedRoots.has(path.resolve(filePath))) return false;
      if (shouldIgnoreDir(path.basename(filePath), activeConfig.ignoreDirNames)) return true;
      return Boolean(stats?.isFile() && isLeftOut(filePath));
    },
  });

  watcher.on('add', (filePath: string) => {
    if (shouldIgnoreFile(path.basename(filePath))) return;
    console.log(`[watch] Detected new/moved media: ${filePath}`);
    unlinkedQueue.delete(filePath);
    addedQueue.add(filePath);
    scheduleFlush();
  });

  watcher.on('unlink', (filePath: string) => {
    if (shouldIgnoreFile(path.basename(filePath))) return;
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
    if ((await loadState()).activeBatches.length === 0 || running) return;
    running = true;
    let release = () => {};
    try {
      release = await takeTurn();
      const state = await loadState(); // Another run may have finished them in the meantime
      for (const active of [...state.activeBatches]) {
        const job = await getGeminiBatchStatus(active.geminiBatchName);
        if (isTerminalBatchState(String(job.state))) {
          await finalizeActiveBatch(active, state, 10_000, 60_000, args.useWhisper);
        }
      }
    } catch (err) {
      console.error('[watch] Batch check error:', err);
    } finally {
      release();
      finishRun();
    }
  }, 5 * 60_000);

  watcher.once('ready', () => void checkAtStart());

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
        assetErrorMap.set(item.assetId, `no description came back (${plainReason(res.error ?? 'missing in the batch')})`);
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

      const saved = await persistOrNote(item, assetErrorMap, res.parsed.scenes, waveTempDir, whisperWords);
      if (!saved) continue;
      totalScenes += saved.sceneCount;
      assetUsableMap.set(item.assetId, (assetUsableMap.get(item.assetId) ?? false) || saved.anyUsable);

      if ((idx + 1) % 5 === 0 || idx + 1 === entries.length) {
        console.log(
          `[recover-batch] Persisted ${idx + 1}/${entries.length} entries (scenesSoFar=${totalScenes})`,
        );
      }
    }

    await finishAssets(seenItems, assetUsableMap, assetErrorMap, state);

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
      `[recover-batch done] batch=${batchName} assets=${new Set(seenItems.map((i) => i.assetId)).size} scenes=${totalScenes} inputTokens=${totalInput} outputTokens=${totalOutput} actualUsd=$${actualUsd.toFixed(6)}`,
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
      : sql`${assets.mediaType} = 'video' AND ${assets.status} IN ('indexed', 'skipped_unusable') AND ${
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

/** Every command that changes the index or the local notes, but not `watch`, which takes a turn for each piece of work. */
const WRITING_COMMANDS = ['scan', 'sync', 'transcribe-backfill', 'transcribe-restore', 'recover-batch'];

const atWork = (heldBy: string) => `Another run is at work on this library: ${heldBy}.`;

async function main() {
  activeConfig = await loadLibraryConfig({ cwd: REPO_ROOT });
  activeProfileMarkdown = await loadProfileMarkdown(activeConfig, { cwd: REPO_ROOT });
  const args = parseArgs(process.argv.slice(2));
  activeRoots = args.roots;
  if (args.dryRun && ['watch', 'recover-batch'].includes(args.command)) {
    throw new Error(`${args.command} has no preview, so nothing was done.`);
  }
  const isWriting = WRITING_COMMANDS.includes(args.command) && !args.dryRun;
  if (!CAN_LOCK && (isWriting || args.command === 'watch')) {
    console.warn('[warn] Two runs at once are only kept apart on macOS. Make sure that no other run is going.');
  }
  if (isWriting) {
    // Kept until the process ends
    const lock = await takeLock(resolveStatePath(activeConfig), args.command);
    if ('heldBy' in lock) {
      console.error(`${atWork(lock.heldBy)} Nothing was done. Start this again when it has finished.`);
      process.exitCode = 1;
      return;
    }
  }
  if (args.command === 'status') {
    if (!(await runStatus(args))) process.exitCode = 1;
  } else if (args.command === 'watch') {
    await runWatch(args);
  } else if (args.command === 'scan' || args.command === 'sync') {
    if (!(await runScan(args))) process.exitCode = 1;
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
