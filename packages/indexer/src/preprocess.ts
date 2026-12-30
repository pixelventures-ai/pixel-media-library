import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isRawPhoto } from '@pixel-media-library/shared';

const execFileAsync = promisify(execFile);

export const TEMP_PROXY_ROOT = '/tmp/pixel-media-proxies';

async function runFfmpeg(args: string[]): Promise<void> {
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function createWaveTempDir(waveId: string): Promise<string> {
  const dir = path.join(TEMP_PROXY_ROOT, waveId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function removeWaveTempDir(waveTempDir: string): Promise<void> {
  await fs.rm(waveTempDir, { recursive: true, force: true });
}

export async function createVideoProxy(opts: {
  srcPath: string;
  outPath: string;
  offsetSec: number;
  durationSec: number;
  hasAudio: boolean;
  is360: boolean;
  videoStreams: number;
}): Promise<number> {
  const useFastKeyframes = opts.durationSec >= 15;

  const buildArgs = (mode: 'fast' | 'fallback'): string[] => {
    const args: string[] = ['-y'];
    const useSeparateAudio = mode === 'fast' && useFastKeyframes && opts.hasAudio;
    const audioInputIdx = useSeparateAudio ? 1 : 0;
    const vCodec = mode === 'fast' ? 'h264_videotoolbox' : 'libx264';

    if (mode === 'fast') {
      args.push('-hwaccel', 'videotoolbox');
      if (useFastKeyframes) {
        args.push('-skip_frame', 'nokey');
      }
    }
    if (opts.offsetSec > 0) {
      args.push('-ss', opts.offsetSec.toFixed(2));
    }
    args.push('-i', opts.srcPath);

    if (useSeparateAudio) {
      args.push('-vn');
      if (opts.offsetSec > 0) {
        args.push('-ss', opts.offsetSec.toFixed(2));
      }
      args.push('-i', opts.srcPath);
    }

    if (opts.durationSec > 0) {
      args.push('-t', opts.durationSec.toFixed(2));
    }

    if (opts.is360 && opts.videoStreams >= 2) {
      // Insta360 dual-lens: extract 1fps BEFORE scaling so dropped frames are never resized
      args.push(
        '-filter_complex',
        '[0:v:0]fps=1:round=up,scale=360:360[l];[0:v:1]fps=1:round=up,scale=360:360[r];[l][r]hstack=inputs=2[v]',
        '-map',
        '[v]',
        '-c:v',
        vCodec,
        '-b:v',
        '450k',
        '-pix_fmt',
        'yuv420p',
      );
    } else {
      const fpsPrefix = opts.durationSec > 0 && opts.durationSec < 2 ? '' : 'fps=1:round=up,';
      args.push(
        '-map',
        '0:v:0',
        '-vf',
        `${fpsPrefix}scale='if(gte(iw,ih),-2,360)':'if(gte(iw,ih),360,-2)'`,
        '-c:v',
        vCodec,
        '-b:v',
        '350k',
        '-pix_fmt',
        'yuv420p',
      );
    }

    if (opts.hasAudio) {
      args.push('-map', `${audioInputIdx}:a:0?`, '-c:a', 'aac', '-ac', '1', '-b:a', '64k');
    } else {
      args.push('-an');
    }
    args.push('-movflags', '+faststart', opts.outPath);
    return args;
  };

  const probeVideoStream = async (): Promise<string> => {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'csv=p=0',
      opts.outPath,
    ]);
    return stdout.trim();
  };

  let hasVideo = false;
  try {
    await runFfmpeg(buildArgs('fast'));
    hasVideo = Boolean(await probeVideoStream());
  } catch {
    hasVideo = false;
  }

  if (!hasVideo) {
    await runFfmpeg(buildArgs('fallback'));
    hasVideo = Boolean(await probeVideoStream());
    if (!hasVideo) {
      throw new Error(`Proxy output missing video stream for ${opts.srcPath}`);
    }
  }

  const stat = await fs.stat(opts.outPath);
  return stat.size;
}

export async function createPhotoProxy(opts: {
  srcPath: string;
  outPath: string;
  maxEdge?: number;
}): Promise<number> {
  const maxEdge = opts.maxEdge ?? 1024;
  if (isRawPhoto(opts.srcPath)) {
    await execFileAsync('sips', [
      '-s',
      'format',
      'jpeg',
      '-s',
      'formatOptions',
      '82',
      '--resampleHeightWidthMax',
      String(maxEdge),
      opts.srcPath,
      '--out',
      opts.outPath,
    ]);
  } else {
    try {
      await runFfmpeg([
        '-y',
        '-i',
        opts.srcPath,
        '-vf',
        `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`,
        '-frames:v',
        '1',
        '-q:v',
        '4',
        opts.outPath,
      ]);
    } catch {
      // Fallback to macOS sips (e.g., HEIC edge cases)
      await execFileAsync('sips', [
        '-s',
        'format',
        'jpeg',
        '-s',
        'formatOptions',
        '82',
        '--resampleHeightWidthMax',
        String(maxEdge),
        opts.srcPath,
        '--out',
        opts.outPath,
      ]);
    }
  }
  const stat = await fs.stat(opts.outPath);
  return stat.size;
}

export async function extractKeyframeJpeg(opts: {
  srcPath: string;
  outPath: string;
  mediaType: 'video' | 'photo';
  atSec: number;
  is360: boolean;
  videoStreams: number;
}): Promise<Buffer> {
  if (opts.mediaType === 'photo') {
    await createPhotoProxy({ srcPath: opts.srcPath, outPath: opts.outPath, maxEdge: 720 });
    return fs.readFile(opts.outPath);
  }

  const seekSec = Math.max(0, opts.atSec);
  if (opts.is360 && opts.videoStreams >= 2) {
    try {
      // Try equirectangular stitch preview from dual fisheye streams
      await runFfmpeg([
        '-y',
        '-ss',
        seekSec.toFixed(2),
        '-i',
        opts.srcPath,
        '-frames:v',
        '1',
        '-filter_complex',
        '[0:v:0][0:v:1]hstack=inputs=2,v360=dfisheye:e:ih_fov=190:iv_fov=190,scale=720:-2',
        '-q:v',
        '4',
        opts.outPath,
      ]);
      return fs.readFile(opts.outPath);
    } catch {
      // Fallback to clean side-by-side dual-lens frame
      await runFfmpeg([
        '-y',
        '-ss',
        seekSec.toFixed(2),
        '-i',
        opts.srcPath,
        '-frames:v',
        '1',
        '-filter_complex',
        '[0:v:0][0:v:1]hstack=inputs=2,scale=720:-2',
        '-q:v',
        '4',
        opts.outPath,
      ]);
      return fs.readFile(opts.outPath);
    }
  }

  await runFfmpeg([
    '-y',
    '-ss',
    seekSec.toFixed(2),
    '-i',
    opts.srcPath,
    '-frames:v',
    '1',
    '-vf',
    "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
    '-q:v',
    '4',
    opts.outPath,
  ]);
  return fs.readFile(opts.outPath);
}
