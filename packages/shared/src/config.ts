import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export interface UnwrapRule {
  prefixSegments: string[];
}

export interface LibraryConfig {
  mediaRoots: string[];
  ignoreDirNames: string[];
  personalPathSegments: string[];
  unwrapRules: UnwrapRule[];
  brandName: string;
  statePath: string;
  profilePath: string;
  postExportCommand?: string;
}

const RawConfigSchema = z.object({
  mediaRoots: z.array(z.string().min(1)).optional(),
  ignoreDirNames: z.array(z.string().min(1)).optional(),
  personalPathSegments: z.array(z.string().min(1)).optional(),
  unwrapRules: z
    .array(
      z.object({
        prefixSegments: z.array(z.string().min(1)).min(1),
      }),
    )
    .optional(),
  brandName: z.string().min(1).optional(),
  statePath: z.string().min(1).optional(),
  profilePath: z.string().min(1).optional(),
  postExportCommand: z.string().optional(),
});

export function expandTilde(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function defaultStatePath(): string {
  return path.join(os.homedir(), '.pixel-media', 'state.json');
}

export async function loadLibraryConfig(opts?: {
  cwd?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<LibraryConfig> {
  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const cfgPath = opts?.configPath
    ? expandTilde(opts.configPath)
    : env.PIXEL_MEDIA_CONFIG_PATH?.trim()
      ? expandTilde(env.PIXEL_MEDIA_CONFIG_PATH.trim())
      : path.join(cwd, 'pixel-media.config.json');

  let parsed: z.infer<typeof RawConfigSchema> = {};
  try {
    const raw = await fs.readFile(cfgPath, 'utf8');
    parsed = RawConfigSchema.parse(JSON.parse(raw));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  const envRoots = env.MEDIA_ROOTS?.trim()
    ? env.MEDIA_ROOTS.split(',')
        .map((s) => expandTilde(s.trim()))
        .filter(Boolean)
    : null;

  const mediaRoots = envRoots ?? (parsed.mediaRoots ?? []).map((r) => expandTilde(r.trim())).filter(Boolean);

  const personalPathSegments = (parsed.personalPathSegments ?? ['personal'])
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const envState = env.PIXEL_MEDIA_STATE_PATH?.trim();
  const statePath = envState
    ? expandTilde(envState)
    : parsed.statePath?.trim()
      ? expandTilde(parsed.statePath.trim())
      : defaultStatePath();

  const postExportCommand = parsed.postExportCommand?.trim() || undefined;

  return {
    mediaRoots,
    ignoreDirNames: (parsed.ignoreDirNames ?? []).map((s) => s.trim()).filter(Boolean),
    personalPathSegments: personalPathSegments.length > 0 ? personalPathSegments : ['personal'],
    unwrapRules: parsed.unwrapRules ?? [],
    brandName: parsed.brandName?.trim() || 'Pixel Media',
    statePath,
    profilePath: parsed.profilePath?.trim() || 'profile.md',
    postExportCommand,
  };
}

export async function loadProfileMarkdown(
  config: Pick<LibraryConfig, 'profilePath'>,
  opts?: { cwd?: string },
): Promise<string> {
  const cwd = opts?.cwd ?? process.cwd();
  const rawPath = expandTilde(config.profilePath || 'profile.md');
  const resolved = path.isAbsolute(rawPath) ? rawPath : path.join(cwd, rawPath);
  try {
    const content = await fs.readFile(resolved, 'utf8');
    return content.trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return '';
    throw err;
  }
}
