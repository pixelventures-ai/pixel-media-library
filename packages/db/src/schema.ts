import { SQL, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  doublePrecision,
  halfvec,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { EditClip, TranscriptWord } from '@pixel-media-library/shared';

export const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

export const mediaTypeEnum = pgEnum('media_type', ['video', 'photo']);
export const collectionEnum = pgEnum('collection_type', ['business', 'personal']);
export const assetStatusEnum = pgEnum('asset_status', [
  'discovered',
  'proxied',
  'batch_submitted',
  'indexed',
  'skipped_unusable',
  'failed',
]);
export const editPlanPlatformEnum = pgEnum('edit_plan_platform', [
  'instagram_reels',
  'tiktok',
  'youtube_shorts',
  'youtube_long',
  'x',
  'linkedin',
  'website',
  'blog',
]);
export const editPlanStatusEnum = pgEnum('edit_plan_status', [
  'draft',
  'approved',
  'rendering',
  'rendered',
  'published',
  'failed',
]);

export const assets = pgTable(
  'assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contentHash: text('content_hash').notNull().unique(),
    localPath: text('local_path').notNull(),
    mediaRoot: text('media_root').notNull(),
    relativePath: text('relative_path').notNull(),
    projectFolder: text('project_folder').notNull(),
    collection: collectionEnum('collection').notNull().default('business'),
    filename: text('filename').notNull(),
    /** Every further place of the same content. `local_path` is the main one. */
    otherPaths: text('other_paths').array().notNull().default(sql`'{}'::text[]`),
    mediaType: mediaTypeEnum('media_type').notNull(),
    is360: boolean('is_360').notNull().default(false),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    durationSec: real('duration_sec'),
    width: integer('width'),
    height: integer('height'),
    aspectRatio: text('aspect_ratio').notNull().default('other'),
    fps: real('fps'),
    codec: text('codec'),
    fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }).notNull().default(0),
    gpsLat: doublePrecision('gps_lat'),
    gpsLon: doublePrecision('gps_lon'),
    locationLabel: text('location_label'),
    status: assetStatusEnum('status').notNull().default('discovered'),
    errorMessage: text('error_message'),
    indexedModel: text('indexed_model'),
    embeddingModel: text('embedding_model'),
    transcriptWords: jsonb('transcript_words').$type<TranscriptWord[] | null>(),
    transcriptModel: text('transcript_model'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('assets_captured_at_idx').on(t.capturedAt),
    index('assets_aspect_ratio_idx').on(t.aspectRatio),
    index('assets_collection_idx').on(t.collection),
    index('assets_project_folder_idx').on(t.projectFolder),
    index('assets_status_idx').on(t.status),
    index('assets_media_type_idx').on(t.mediaType),
  ],
);

export const scenes = pgTable(
  'scenes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
    sceneIndex: integer('scene_index').notNull(),
    startSec: real('start_sec').notNull().default(0),
    endSec: real('end_sec').notNull().default(0),
    summary: text('summary').notNull(),
    transcript: text('transcript').notNull().default(''),
    transcriptWords: jsonb('transcript_words').$type<TranscriptWord[] | null>(),
    subjects: text('subjects').array().notNull().default(sql`'{}'::text[]`),
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    mood: text('mood'),
    lighting: text('lighting'),
    cameraMotion: text('camera_motion'),
    visualScore: smallint('visual_score').notNull().default(5),
    hookScore: smallint('hook_score').notNull().default(5),
    hasSpeech: boolean('has_speech').notNull().default(false),
    isUsable: boolean('is_usable').notNull().default(true),
    keyframeR2Key: text('keyframe_r2_key').notNull(),
    keyframeUrl: text('keyframe_url'),
    textEmbedding: halfvec('text_embedding', { dimensions: 1536 }),
    visualEmbedding: halfvec('visual_embedding', { dimensions: 1536 }),
    fts: tsvector('fts').generatedAlwaysAs(
      (): SQL =>
        sql`setweight(to_tsvector('english', coalesce(${scenes.summary}, '')), 'A') || setweight(to_tsvector('english', coalesce(${scenes.transcript}, '')), 'B') || setweight(to_tsvector('english', immutable_array_to_string(${scenes.tags}, ' ') || ' ' || immutable_array_to_string(${scenes.subjects}, ' ')), 'A')`,
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('scenes_asset_scene_unique_idx').on(t.assetId, t.sceneIndex),
    index('scenes_text_emb_idx').using('hnsw', t.textEmbedding.op('halfvec_cosine_ops')),
    index('scenes_visual_emb_idx').using('hnsw', t.visualEmbedding.op('halfvec_cosine_ops')),
    index('scenes_fts_idx').using('gin', t.fts),
    index('scenes_tags_idx').using('gin', t.tags),
    index('scenes_subjects_idx').using('gin', t.subjects),
    index('scenes_asset_id_idx').on(t.assetId),
    index('scenes_visual_score_idx').on(t.visualScore),
    index('scenes_hook_score_idx').on(t.hookScore),
    index('scenes_is_usable_idx').on(t.isUsable),
  ],
);

export const editPlans = pgTable('edit_plans', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  platform: editPlanPlatformEnum('platform').notNull(),
  aspectRatio: text('aspect_ratio').notNull().default('9:16'),
  hookText: text('hook_text'),
  captionCopy: text('caption_copy'),
  scriptVoiceover: text('script_voiceover'),
  clipsJson: jsonb('clips_json').$type<EditClip[]>().notNull(),
  status: editPlanStatusEnum('status').notNull().default('draft'),
  outputVideoPath: text('output_video_path'),
  outputFcpxmlPath: text('output_fcpxml_path'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const publishLog = pgTable(
  'publish_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sceneId: uuid('scene_id')
      .notNull()
      .references(() => scenes.id, { onDelete: 'cascade' }),
    editPlanId: uuid('edit_plan_id').references(() => editPlans.id, { onDelete: 'set null' }),
    platform: text('platform').notNull(),
    publishedUrl: text('published_url'),
    notes: text('notes'),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('publish_log_scene_id_idx').on(t.sceneId),
    index('publish_log_scene_platform_idx').on(t.sceneId, t.platform),
  ],
);

export const batchJobs = pgTable('batch_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  geminiBatchName: text('gemini_batch_name').notNull().unique(),
  assetIds: uuid('asset_ids').array().notNull(),
  status: text('status').notNull(),
  estimatedCostUsd: numeric('estimated_cost_usd', { precision: 10, scale: 6 }),
  actualInputTokens: integer('actual_input_tokens'),
  actualOutputTokens: integer('actual_output_tokens'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
