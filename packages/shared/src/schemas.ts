import { z } from 'zod';

export const GEMINI_ANALYSIS_MODEL = 'gemini-helium';
export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-2';
export const EMBEDDING_DIMENSIONS = 1536;
export const MAX_WAVE_PROXY_GB = 10;
export const VIDEO_CHUNK_MAX_SEC = 1200; // 20 minutes

export const MediaTypeSchema = z.enum(['video', 'photo']);
export const CollectionSchema = z.enum(['business', 'personal']);
export const AssetStatusSchema = z.enum([
  'discovered',
  'proxied',
  'batch_submitted',
  'indexed',
  'skipped_unusable',
  'failed',
]);

export const EditPlanPlatformSchema = z.enum([
  'instagram_reels',
  'tiktok',
  'youtube_shorts',
  'youtube_long',
  'x',
  'linkedin',
  'website',
  'blog',
]);

export const EditPlanStatusSchema = z.enum([
  'draft',
  'approved',
  'rendering',
  'rendered',
  'published',
  'failed',
]);

export const SceneItemSchema = z.object({
  start_sec: z.number().min(0),
  end_sec: z.number().min(0),
  summary: z.string().min(1),
  transcript: z.string().default(''),
  subjects: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  mood: z.string().default('neutral'),
  lighting: z.string().default('natural'),
  camera_motion: z.string().default('static'),
  visual_score: z.number().int().min(1).max(10),
  hook_score: z.number().int().min(1).max(10),
  has_speech: z.boolean().default(false),
  is_usable: z.boolean().default(true),
});

export type SceneItem = z.infer<typeof SceneItemSchema>;

export const TranscriptWordSchema = z.object({
  word: z.string(),
  start: z.number().min(0),
  end: z.number().min(0),
});

export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const SceneAnalysisResponseSchema = z.object({
  scenes: z.array(SceneItemSchema).min(1),
});

export type SceneAnalysisResponse = z.infer<typeof SceneAnalysisResponseSchema>;

export const EditClipSchema = z.object({
  scene_id: z.string().uuid(),
  asset_id: z.string().uuid(),
  trim_start_sec: z.number().min(0),
  trim_end_sec: z.number().min(0),
  overlay_text: z.string().optional(),
  audio_mode: z.enum(['original', 'muted', 'ducked']).default('original'),
  transition: z.enum(['cut', 'fade', 'crossfade']).default('cut'),
});

export type EditClip = z.infer<typeof EditClipSchema>;

export const CreateEditPlanInputSchema = z.object({
  title: z.string().min(1).max(200),
  platform: EditPlanPlatformSchema,
  aspect_ratio: z.enum(['9:16', '16:9', '4:5', '1:1']).default('9:16'),
  hook_text: z.string().max(160).optional(),
  caption_copy: z.string().max(2200).optional(),
  script_voiceover: z.string().max(5000).optional(),
  clips: z.array(EditClipSchema).min(1).max(40),
  auto_approve: z.boolean().default(false),
});

export type CreateEditPlanInput = z.infer<typeof CreateEditPlanInputSchema>;

export const SearchMediaInputSchema = z.object({
  query: z.string().min(1).max(500),
  media_type: z.enum(['all', 'video', 'photo']).default('all'),
  collection: z.enum(['business', 'personal', 'all']).default('business'),
  project_folder: z.string().max(200).optional(),
  aspect_ratio: z.enum(['16:9', '9:16', '3:2', '2:3', '4:5', '3:4', '4:3', '1:1', '360', 'other']).optional(),
  min_visual_score: z.number().int().min(1).max(10).default(5),
  min_hook_score: z.number().int().min(1).max(10).optional(),
  unused_on_platform: EditPlanPlatformSchema.optional(),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  include_unusable: z.boolean().default(false),
  limit: z.number().int().min(1).max(25).default(12),
});

export type SearchMediaInput = z.infer<typeof SearchMediaInputSchema>;

export function describeTimeOfDay(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hour = d.getHours();
  const bucket =
    hour >= 5 && hour <= 11
      ? 'morning'
      : hour >= 12 && hour <= 16
        ? 'afternoon'
        : hour >= 17 && hour <= 20
          ? 'evening'
          : 'night';
  const dateStr = d.toISOString().slice(0, 10);
  const hh = String(hour).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${dateStr} ${hh}:${mm} (${bucket})`;
}

export function buildSceneEmbeddingText(scene: {
  projectFolder: string;
  subFolder?: string;
  filename?: string;
  is360?: boolean;
  capturedAtIso?: string | null;
  summary: string;
  transcript: string;
  subjects: string[];
  tags: string[];
  mood?: string | null;
  lighting?: string | null;
}): string {
  const tod = describeTimeOfDay(scene.capturedAtIso);
  const parts = [
    `Project: ${scene.projectFolder}`,
    scene.subFolder ? `Folder: ${scene.subFolder}` : '',
    scene.is360 ? 'Format: 360-degree Insta360' : '',
    tod ? `Captured: ${tod}` : '',
    `Summary: ${scene.summary}`,
    scene.transcript ? `Transcript: ${scene.transcript}` : '',
    scene.subjects.length ? `Subjects: ${scene.subjects.join(', ')}` : '',
    scene.tags.length ? `Tags: ${scene.tags.join(', ')}` : '',
    scene.mood ? `Mood: ${scene.mood}` : '',
    scene.lighting ? `Lighting: ${scene.lighting}` : '',
  ].filter(Boolean);
  return parts.join('\n');
}

export function slugifyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'untitled'
  );
}
