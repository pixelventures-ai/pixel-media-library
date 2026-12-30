import { exec, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import { assets, editPlans, getDb, scenes } from '@pixel-media-library/db';
import {
  expandTilde,
  loadLibraryConfig,
  slugifyTitle,
  type TranscriptWord,
} from '@pixel-media-library/shared';
import { buildFcpxml, type FcpxmlClipRef } from './fcpxml.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const EXPORT_FPS = 30;

export interface ExportedClipManifest {
  index: number;
  sceneId: string;
  assetId: string;
  sourcePath: string;
  clipPath: string;
  durationSec: number;
  durationFrames: number;
  overlayText?: string;
  captionWords?: TranscriptWord[];
  audioMode: 'original' | 'muted' | 'ducked';
  transition: 'cut' | 'fade' | 'crossfade';
}

export interface ExportManifest {
  editPlanId: string;
  title: string;
  platform: string;
  aspectRatio: string;
  width: number;
  height: number;
  fps: number;
  hookText: string | null;
  captionCopy: string | null;
  brandName: string;
  roughCutPath: string;
  fcpxmlPath: string;
  clipsDir: string;
  clips: ExportedClipManifest[];
}

export async function writeExportManifest(
  exportDir: string,
  manifest: ExportManifest,
): Promise<string> {
  await fs.mkdir(exportDir, { recursive: true });
  const manifestPath = path.join(exportDir, 'edit-plan.json');
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifestPath;
}

export function runPostExportCommand(
  command: string,
  manifestPath: string,
  exportDir: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    exec(
      command,
      {
        cwd: REPO_ROOT,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          PIXEL_MEDIA_MANIFEST_PATH: manifestPath,
          PIXEL_MEDIA_EXPORT_DIR: exportDir,
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof err.code === 'number' ? err.code : 1;
          reject(
            new Error(
              `postExportCommand failed with exit code ${code}: ${stderr.trim() || err.message}`,
            ),
          );
          return;
        }
        resolve({ exitCode: 0, stdout, stderr });
      },
    );
  });
}

export async function finalizePostExport(opts: {
  postExportCommand?: string;
  exportDir: string;
  manifestPath: string;
  roughCutPath: string;
  outputFcpxmlPath: string;
  slug: string;
}): Promise<{
  ok: boolean;
  exportDir: string;
  manifestPath: string;
  outputVideoPath: string;
  outputFcpxmlPath: string;
  error?: string;
}> {
  let finalVideoPath = opts.roughCutPath;
  if (opts.postExportCommand) {
    try {
      await runPostExportCommand(opts.postExportCommand, opts.manifestPath, opts.exportDir);
      const customRendered = path.join(opts.exportDir, `${opts.slug}.mp4`);
      try {
        await fs.access(customRendered);
        finalVideoPath = customRendered;
      } catch {
        // Keep roughCutPath if postExportCommand wrote elsewhere
      }
    } catch (err) {
      return {
        ok: false,
        exportDir: opts.exportDir,
        manifestPath: opts.manifestPath,
        outputVideoPath: opts.roughCutPath,
        outputFcpxmlPath: opts.outputFcpxmlPath,
        error: String(err),
      };
    }
  }
  return {
    ok: true,
    exportDir: opts.exportDir,
    manifestPath: opts.manifestPath,
    outputVideoPath: finalVideoPath,
    outputFcpxmlPath: opts.outputFcpxmlPath,
  };
}

function getTargetDimensions(aspectRatio: string): { width: number; height: number } {
  switch (aspectRatio) {
    case '16:9':
      return { width: 1920, height: 1080 };
    case '4:5':
      return { width: 1080, height: 1350 };
    case '1:1':
      return { width: 1080, height: 1080 };
    case '9:16':
    default:
      return { width: 1080, height: 1920 };
  }
}

async function notifyMacOS(title: string, message: string): Promise<void> {
  try {
    const safeTitle = title.replace(/"/g, '\\"');
    const safeMsg = message.replace(/"/g, '\\"');
    await execFileAsync('osascript', [
      '-e',
      `display notification "${safeMsg}" with title "${safeTitle}"`,
    ]);
  } catch {
    // Non-fatal on headless or non-macOS systems
  }
}

async function hasAudioStream(filePath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=codec_type',
      '-of',
      'csv=p=0',
      filePath,
    ]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function getVideoStreamCount(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=index',
      '-of',
      'csv=p=0',
      filePath,
    ]);
    return stdout.trim().split('\n').filter(Boolean).length;
  } catch {
    return 1;
  }
}

async function trimAndReframeClip(opts: {
  srcPath: string;
  outPath: string;
  trimStartSec: number;
  durationSec: number;
  width: number;
  height: number;
  is360: boolean;
  mediaType: 'video' | 'photo';
  audioMode: 'original' | 'muted' | 'ducked';
}): Promise<{ hasAudio: boolean }> {
  const dur = Math.max(0.5, opts.durationSec);
  const w = opts.width;
  const h = opts.height;

  const encodeWithFallback = async (buildArgs: (codec: string) => string[]) => {
    try {
      await execFileAsync('ffmpeg', buildArgs('h264_videotoolbox'), {
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      await execFileAsync('ffmpeg', buildArgs('libx264'), {
        maxBuffer: 16 * 1024 * 1024,
      });
    }
  };

  if (opts.mediaType === 'photo') {
    await encodeWithFallback((codec) => [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-loop',
      '1',
      '-i',
      opts.srcPath,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      dur.toFixed(2),
      '-vf',
      `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=${EXPORT_FPS},setsar=1`,
      '-c:v',
      codec,
      '-b:v',
      '6M',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '192k',
      '-shortest',
      '-movflags',
      '+faststart',
      opts.outPath,
    ]);
    return { hasAudio: false };
  }

  const audioPresent = (await hasAudioStream(opts.srcPath)) && opts.audioMode !== 'muted';
  const vStreams = await getVideoStreamCount(opts.srcPath);

  const buildVideoArgs = (filterArgs: string[], codec: string): string[] => {
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (opts.trimStartSec > 0) args.push('-ss', opts.trimStartSec.toFixed(2));
    args.push('-i', opts.srcPath);
    if (!audioPresent) {
      args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
    }
    args.push('-t', dur.toFixed(2), ...filterArgs);
    if (audioPresent) {
      const af =
        opts.audioMode === 'ducked'
          ? 'loudnorm=I=-14:TP=-1.5:LRA=11,volume=0.25'
          : 'loudnorm=I=-14:TP=-1.5:LRA=11';
      args.push('-map', '0:a:0', '-af', af);
    } else {
      args.push('-map', '1:a:0', '-shortest');
    }
    args.push(
      '-c:v',
      codec,
      '-b:v',
      '8M',
      '-r',
      String(EXPORT_FPS),
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      opts.outPath,
    );
    return args;
  };

  if (opts.is360 && vStreams >= 2) {
    try {
      await encodeWithFallback((codec) =>
        buildVideoArgs(
          [
            '-filter_complex',
            `[0:v:0][0:v:1]hstack=inputs=2,v360=dfisheye:flat:ih_fov=190:iv_fov=190:h_fov=70:v_fov=105:w=${w}:h=${h},setsar=1[v]`,
            '-map',
            '[v]',
          ],
          codec,
        ),
      );
      return { hasAudio: audioPresent };
    } catch {
      // Fall back to standard crop on primary video stream
    }
  }

  await encodeWithFallback((codec) =>
    buildVideoArgs(
      [
        '-map',
        '0:v:0',
        '-vf',
        `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=${EXPORT_FPS},setsar=1`,
      ],
      codec,
    ),
  );
  return { hasAudio: audioPresent };
}

async function stitchRoughCut(clipPaths: string[], outPath: string): Promise<void> {
  if (clipPaths.length === 1) {
    await fs.copyFile(clipPaths[0]!, outPath);
    return;
  }
  const listPath = `${outPath}.concat.txt`;
  const lines = clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
  await fs.writeFile(listPath, `${lines}\n`, 'utf8');
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        outPath,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
  } finally {
    await fs.rm(listPath, { force: true }).catch(() => {});
  }
}

/**
 * Exports one approved edit plan into a persistent folder containing:
 * - trimmed clips (`clips/clip_N.mp4`)
 * - stitched rough-cut MP4 (`<slug>-rough-cut.mp4`)
 * - Final Cut Pro XML timeline (`<slug>.fcpxml`)
 * - structured `edit-plan.json` manifest (with Whisper word-level captions)
 * Optionally runs `config.postExportCommand` (e.g. a local Remotion project).
 */
export async function exportEditPlan(editPlanId: string): Promise<{
  ok: boolean;
  exportDir?: string;
  manifestPath?: string;
  outputVideoPath?: string;
  outputFcpxmlPath?: string;
  error?: string;
}> {
  const db = getDb();
  const config = await loadLibraryConfig({ cwd: REPO_ROOT });

  // Phase A: Claim & Fetch (Short-Lived DB Burst)
  const [plan] = await db
    .update(editPlans)
    .set({ status: 'rendering', updatedAt: new Date(), errorMessage: null })
    .where(and(eq(editPlans.id, editPlanId), eq(editPlans.status, 'approved')))
    .returning();

  if (!plan) {
    return { ok: false, error: `Plan ${editPlanId} not found or not in 'approved' state.` };
  }

  const assetIds = [...new Set(plan.clipsJson.map((c) => c.asset_id))];
  const assetRows = await db.select().from(assets).where(inArray(assets.id, assetIds));
  const assetMap = new Map(assetRows.map((a) => [a.id, a]));

  const sceneIds = [...new Set(plan.clipsJson.map((c) => c.scene_id))];
  const sceneRows = await db.select().from(scenes).where(inArray(scenes.id, sceneIds));
  const sceneMap = new Map(sceneRows.map((s) => [s.id, s]));

  // Phase B: 100% Local FFmpeg + FCPXML + Manifest Export
  const { width, height } = getTargetDimensions(plan.aspectRatio);
  const baseOutDir = expandTilde(
    process.env.EXPORT_OUTPUT_DIR ||
      process.env.RENDER_OUTPUT_DIR ||
      path.join(os.homedir(), 'Movies/PixelMedia-Exports'),
  );
  const dateStamp = new Date().toISOString().slice(0, 10);
  const slug = slugifyTitle(plan.title);
  const exportDir = path.join(baseOutDir, `${dateStamp}_${slug}_${plan.id.slice(0, 8)}`);
  const clipsDir = path.join(exportDir, 'clips');
  const roughCutPath = path.join(exportDir, `${slug}-rough-cut.mp4`);
  const outputFcpxmlPath = path.join(exportDir, `${slug}.fcpxml`);

  try {
    await fs.mkdir(clipsDir, { recursive: true });

    const manifestClips: ExportedClipManifest[] = [];
    const fcpxmlClips: FcpxmlClipRef[] = [];

    for (let i = 0; i < plan.clipsJson.length; i++) {
      const clip = plan.clipsJson[i]!;
      const asset = assetMap.get(clip.asset_id);
      if (!asset) throw new Error(`Missing asset record ${clip.asset_id}`);
      await fs.access(asset.localPath);

      const durSec = Math.max(0.5, clip.trim_end_sec - clip.trim_start_sec);
      const clipPath = path.join(clipsDir, `clip_${i}.mp4`);
      const { hasAudio } = await trimAndReframeClip({
        srcPath: asset.localPath,
        outPath: clipPath,
        trimStartSec: clip.trim_start_sec,
        durationSec: durSec,
        width,
        height,
        is360: asset.is360,
        mediaType: asset.mediaType,
        audioMode: clip.audio_mode,
      });

      const scene = sceneMap.get(clip.scene_id);
      const trimEndSec = clip.trim_start_sec + durSec;
      const captionWords =
        !clip.overlay_text &&
        clip.audio_mode !== 'muted' &&
        scene?.transcriptWords &&
        scene.transcriptWords.length > 0
          ? scene.transcriptWords
              .filter((w) => {
                const mid = (w.start + w.end) / 2;
                return mid >= clip.trim_start_sec && mid <= trimEndSec;
              })
              .map((w) => ({
                word: w.word,
                start: Number(Math.max(0, w.start - clip.trim_start_sec).toFixed(3)),
                end: Number(Math.max(0, w.end - clip.trim_start_sec).toFixed(3)),
              }))
          : undefined;

      fcpxmlClips.push({
        id: clip.scene_id,
        name: scene?.summary?.slice(0, 48) || asset.filename,
        localPath: asset.localPath,
        sourceDurationSec: asset.durationSec ?? durSec,
        trimStartSec: clip.trim_start_sec,
        trimEndSec,
        hasAudio,
        width,
        height,
      });

      manifestClips.push({
        index: i,
        sceneId: clip.scene_id,
        assetId: clip.asset_id,
        sourcePath: asset.localPath,
        clipPath,
        durationSec: durSec,
        durationFrames: Math.max(15, Math.round(durSec * EXPORT_FPS)),
        overlayText: clip.overlay_text,
        captionWords: captionWords && captionWords.length > 0 ? captionWords : undefined,
        audioMode: clip.audio_mode,
        transition: clip.transition,
      });
    }

    await stitchRoughCut(
      manifestClips.map((c) => c.clipPath),
      roughCutPath,
    );

    const fcpxml = buildFcpxml({
      title: plan.title,
      width,
      height,
      fps: EXPORT_FPS,
      clips: fcpxmlClips,
    });
    await fs.writeFile(outputFcpxmlPath, fcpxml, 'utf8');

    const manifestPath = await writeExportManifest(exportDir, {
      editPlanId: plan.id,
      title: plan.title,
      platform: plan.platform,
      aspectRatio: plan.aspectRatio,
      width,
      height,
      fps: EXPORT_FPS,
      hookText: plan.hookText ?? null,
      captionCopy: plan.captionCopy ?? null,
      brandName: config.brandName,
      roughCutPath,
      fcpxmlPath: outputFcpxmlPath,
      clipsDir,
      clips: manifestClips,
    });

    const postOutcome = await finalizePostExport({
      postExportCommand: config.postExportCommand,
      exportDir,
      manifestPath,
      roughCutPath,
      outputFcpxmlPath,
      slug,
    });

    if (!postOutcome.ok) {
      await db
        .update(editPlans)
        .set({
          status: 'failed',
          outputVideoPath: postOutcome.outputVideoPath,
          outputFcpxmlPath: postOutcome.outputFcpxmlPath,
          errorMessage: postOutcome.error ?? 'postExportCommand failed',
          updatedAt: new Date(),
        })
        .where(eq(editPlans.id, plan.id));
      await notifyMacOS('Pixel Media Post-Export Hook Failed', (postOutcome.error ?? '').slice(0, 120));
      return postOutcome;
    }

    // Phase C: Final DB Write & Notify
    await db
      .update(editPlans)
      .set({
        status: 'rendered',
        outputVideoPath: postOutcome.outputVideoPath,
        outputFcpxmlPath: postOutcome.outputFcpxmlPath,
        updatedAt: new Date(),
      })
      .where(eq(editPlans.id, plan.id));

    await notifyMacOS('Pixel Media Export Complete', `${plan.title} saved to ${path.basename(exportDir)}`);
    return postOutcome;
  } catch (err) {
    const errMsg = String(err);
    await db
      .update(editPlans)
      .set({
        status: 'failed',
        errorMessage: errMsg,
        updatedAt: new Date(),
      })
      .where(eq(editPlans.id, plan.id));
    await notifyMacOS('Pixel Media Export Failed', errMsg.slice(0, 120));
    return { ok: false, exportDir, error: errMsg };
  }
}
