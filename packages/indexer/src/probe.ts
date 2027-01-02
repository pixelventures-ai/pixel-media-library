import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import exifr from 'exifr';
import {
  classifyAspectRatio,
  getMediaType,
  is360Extension,
  isRawPhoto,
  type AspectRatioLabel,
  type MediaType,
} from '@pixel-media-library/shared';

const execFileAsync = promisify(execFile);

export interface MediaProbeResult {
  mediaType: MediaType;
  is360: boolean;
  videoStreams: number;
  hasAudio: boolean;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  aspectRatio: AspectRatioLabel;
  fps: number | null;
  codec: string | null;
  fileSizeBytes: number;
  capturedAt: Date | null;
  gpsLat: number | null;
  gpsLon: number | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  tags?: Record<string, string>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    size?: string;
    tags?: Record<string, string>;
  };
}

function parseFrameRate(rate?: string): number | null {
  if (!rate || rate === '0/0') return null;
  const [n, d] = rate.split('/').map(Number);
  if (!n || !d || !Number.isFinite(n / d)) return null;
  return Number((n / d).toFixed(3));
}

function getRotation(stream: FfprobeStream): number {
  const fromSide = stream.side_data_list?.find((s) => typeof s.rotation === 'number')?.rotation;
  if (typeof fromSide === 'number') return Math.abs(Math.round(fromSide)) % 360;
  const fromTag = stream.tags?.rotate ? Number(stream.tags.rotate) : 0;
  return Number.isFinite(fromTag) ? Math.abs(Math.round(fromTag)) % 360 : 0;
}

function parseDateSafe(val: unknown): Date | null {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  if (typeof val === 'string') {
    const normalized = val.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
    const d = new Date(normalized);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

function parseIso6709Location(raw?: string | null): { lat: number; lon: number } | null {
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.trim().match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

function parseFilenameTimestamp(filePath: string): Date | null {
  const base = path.basename(filePath);
  const m = base.match(/(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})[_-]?(\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number.isNaN(date.getTime())) return null;
  if (date.getMonth() !== Number(mo) - 1 || date.getDate() !== Number(d)) return null;
  return date;
}

/**
 * Reads the leading header bytes with an explicitly closed FileHandle.
 * Passing a Buffer to exifr avoids exifr@7's leaked internal FileHandle,
 * which throws fatal ERR_INVALID_STATE during GC on Node 26+.
 */
async function readHeadBuffer(filePath: string, maxBytes = 256 * 1024): Promise<Buffer> {
  const fh = await fs.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** What is known about a file that cannot be read: its name, size and date. */
export function unreadableProbe(file: { filePath: string; size: number; mtimeMs: number }): MediaProbeResult {
  return {
    mediaType: getMediaType(file.filePath)!,
    is360: is360Extension(file.filePath),
    videoStreams: 0,
    hasAudio: false,
    durationSec: null,
    width: null,
    height: null,
    aspectRatio: 'other',
    fps: null,
    codec: null,
    fileSizeBytes: file.size,
    capturedAt: parseFilenameTimestamp(file.filePath) ?? (file.mtimeMs ? new Date(file.mtimeMs) : null),
    gpsLat: null,
    gpsLon: null,
  };
}

/** A recording from a browser or a broken-off one does not say how long it is. Its last picture does. */
async function measureDuration(filePath: string): Promise<number | null> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', filePath],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  let last = 0;
  for (const line of stdout.split('\n')) last = Math.max(last, Number.parseFloat(line) || 0);
  return last > 0 ? last : null;
}

export async function probeMediaFile(filePath: string): Promise<MediaProbeResult> {
  const mediaType = getMediaType(filePath);
  if (!mediaType) {
    throw new Error(`Unsupported media file extension: ${filePath}`);
  }
  const stat = await fs.stat(filePath);
  const ext360 = is360Extension(filePath);

  if (mediaType === 'video') {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    const data = JSON.parse(stdout) as FfprobeOutput;
    const streams = data.streams ?? [];
    const vStreams = streams.filter((s) => s.codec_type === 'video');
    const aStreams = streams.filter((s) => s.codec_type === 'audio');
    const primary = vStreams[0];

    let width = primary?.width ?? null;
    let height = primary?.height ?? null;
    if (primary && width && height) {
      const rot = getRotation(primary);
      if (rot === 90 || rot === 270) {
        [width, height] = [height, width];
      }
    }

    const is360 =
      ext360 ||
      (vStreams.length >= 2 &&
        vStreams[0]?.width === vStreams[0]?.height &&
        vStreams[1]?.width === vStreams[1]?.height);

    const durationRaw = data.format?.duration
      ? Number(data.format.duration)
      : vStreams.length > 0
        ? await measureDuration(filePath)
        : null;
    const durationSec = durationRaw && Number.isFinite(durationRaw) ? Number(durationRaw.toFixed(3)) : null;

    const creationTag =
      data.format?.tags?.creation_time ||
      primary?.tags?.creation_time ||
      null;
    const locTag =
      data.format?.tags?.location ||
      data.format?.tags?.['location-eng'] ||
      data.format?.tags?.['com.apple.quicktime.location.ISO6709'] ||
      primary?.tags?.location ||
      null;
    const gps = parseIso6709Location(locTag);

    return {
      mediaType: 'video',
      is360,
      videoStreams: vStreams.length,
      hasAudio: aStreams.length > 0,
      durationSec,
      width,
      height,
      aspectRatio: classifyAspectRatio(width, height, is360),
      fps: parseFrameRate(primary?.avg_frame_rate) ?? parseFrameRate(primary?.r_frame_rate),
      codec: primary?.codec_name ?? null,
      fileSizeBytes: stat.size,
      capturedAt: parseDateSafe(creationTag) ?? parseFilenameTimestamp(filePath) ?? stat.mtime,
      gpsLat: gps?.lat ?? null,
      gpsLon: gps?.lon ?? null,
    };
  }

  // Photo (standard, .insp, .arw, .dng)
  const rawPhoto = isRawPhoto(filePath);
  let width: number | null = null;
  let height: number | null = null;
  let orientation: number | null = null;
  let capturedAt: Date | null = null;
  let gpsLat: number | null = null;
  let gpsLon: number | null = null;
  let codec: string | null = null;

  try {
    const headerBuf = await readHeadBuffer(filePath);
    const exif = (await exifr.parse(headerBuf, {
      tiff: true,
      exif: true,
      gps: true,
      translateValues: false,
    })) as Record<string, unknown> | undefined;
    if (exif) {
      capturedAt = parseDateSafe(exif.DateTimeOriginal ?? exif.CreateDate ?? exif.ModifyDate);
      if (typeof exif.latitude === 'number' && Number.isFinite(exif.latitude)) gpsLat = exif.latitude;
      if (typeof exif.longitude === 'number' && Number.isFinite(exif.longitude)) gpsLon = exif.longitude;
      if (typeof exif.Orientation === 'number') orientation = exif.Orientation;
      // Sony ZV-E10M2 .ARW reports bogus square ExifImageWidth/Height (4128x4128); rely on sips for RAW.
      if (!rawPhoto) {
        if (typeof exif.ExifImageWidth === 'number') width = exif.ExifImageWidth;
        if (typeof exif.ExifImageHeight === 'number') height = exif.ExifImageHeight;
      }
    }
  } catch {
    // Some camera files have quirky EXIF; fall back to ffprobe/sips
  }

  if (!width || !height) {
    // FFmpeg gives the size of one tile for these, not of the picture.
    const isTiled = /\.(heic|heif|avif)$/i.test(filePath);
    if (rawPhoto || isTiled) {
      try {
        const { stdout } = await execFileAsync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath]);
        const wm = stdout.match(/pixelWidth:\s*(\d+)/);
        const hm = stdout.match(/pixelHeight:\s*(\d+)/);
        if (wm?.[1]) width = Number(wm[1]);
        if (hm?.[1]) height = Number(hm[1]);
        if (rawPhoto) codec = 'raw';
      } catch {
        // Ignore if sips cannot read dimensions directly
      }
    } else {
      try {
        const { stdout } = await execFileAsync('ffprobe', [
          '-v',
          'quiet',
          '-print_format',
          'json',
          '-show_streams',
          filePath,
        ]);
        const data = JSON.parse(stdout) as FfprobeOutput;
        const v = data.streams?.[0];
        if (v?.width && v?.height) {
          width = v.width;
          height = v.height;
        }
        codec = v?.codec_name ?? null;
      } catch {
        // Ignore
      }
    }
  }

  if (orientation && [5, 6, 7, 8].includes(orientation) && width && height) {
    if (!rawPhoto || width > height) {
      [width, height] = [height, width];
    }
  }

  return {
    mediaType: 'photo',
    is360: ext360,
    videoStreams: 0,
    hasAudio: false,
    durationSec: null,
    width,
    height,
    aspectRatio: classifyAspectRatio(width, height, ext360),
    fps: null,
    codec: codec ?? (rawPhoto ? 'raw' : 'image'),
    fileSizeBytes: stat.size,
    capturedAt: capturedAt ?? parseFilenameTimestamp(filePath) ?? stat.mtime,
    gpsLat,
    gpsLon,
  };
}
