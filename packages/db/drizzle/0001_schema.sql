CREATE TYPE "public"."asset_status" AS ENUM('discovered', 'proxied', 'batch_submitted', 'indexed', 'skipped_unusable', 'failed');--> statement-breakpoint
CREATE TYPE "public"."collection_type" AS ENUM('business', 'personal');--> statement-breakpoint
CREATE TYPE "public"."edit_plan_platform" AS ENUM('instagram_reels', 'tiktok', 'youtube_shorts', 'youtube_long', 'x', 'linkedin', 'website', 'blog');--> statement-breakpoint
CREATE TYPE "public"."edit_plan_status" AS ENUM('draft', 'approved', 'rendering', 'rendered', 'published', 'failed');--> statement-breakpoint
CREATE TYPE "public"."media_type" AS ENUM('video', 'photo');--> statement-breakpoint
CREATE TABLE "assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"content_hash" text NOT NULL,
	"local_path" text NOT NULL,
	"media_root" text NOT NULL,
	"relative_path" text NOT NULL,
	"project_folder" text NOT NULL,
	"collection" "collection_type" DEFAULT 'business' NOT NULL,
	"filename" text NOT NULL,
	"media_type" "media_type" NOT NULL,
	"is_360" boolean DEFAULT false NOT NULL,
	"captured_at" timestamp with time zone,
	"duration_sec" real,
	"width" integer,
	"height" integer,
	"aspect_ratio" text DEFAULT 'other' NOT NULL,
	"fps" real,
	"codec" text,
	"file_size_bytes" bigint DEFAULT 0 NOT NULL,
	"gps_lat" double precision,
	"gps_lon" double precision,
	"location_label" text,
	"status" "asset_status" DEFAULT 'discovered' NOT NULL,
	"error_message" text,
	"indexed_model" text,
	"embedding_model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assets_content_hash_unique" UNIQUE("content_hash")
);
--> statement-breakpoint
CREATE TABLE "batch_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"gemini_batch_name" text NOT NULL,
	"asset_ids" uuid[] NOT NULL,
	"status" text NOT NULL,
	"estimated_cost_usd" numeric(10, 6),
	"actual_input_tokens" integer,
	"actual_output_tokens" integer,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "batch_jobs_gemini_batch_name_unique" UNIQUE("gemini_batch_name")
);
--> statement-breakpoint
CREATE TABLE "edit_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"platform" "edit_plan_platform" NOT NULL,
	"aspect_ratio" text DEFAULT '9:16' NOT NULL,
	"hook_text" text,
	"caption_copy" text,
	"script_voiceover" text,
	"clips_json" jsonb NOT NULL,
	"status" "edit_plan_status" DEFAULT 'draft' NOT NULL,
	"output_video_path" text,
	"output_fcpxml_path" text,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "publish_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" uuid NOT NULL,
	"edit_plan_id" uuid,
	"platform" text NOT NULL,
	"published_url" text,
	"notes" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scenes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"scene_index" integer NOT NULL,
	"start_sec" real DEFAULT 0 NOT NULL,
	"end_sec" real DEFAULT 0 NOT NULL,
	"summary" text NOT NULL,
	"transcript" text DEFAULT '' NOT NULL,
	"subjects" text[] DEFAULT '{}'::text[] NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"mood" text,
	"lighting" text,
	"camera_motion" text,
	"visual_score" smallint DEFAULT 5 NOT NULL,
	"hook_score" smallint DEFAULT 5 NOT NULL,
	"has_speech" boolean DEFAULT false NOT NULL,
	"is_usable" boolean DEFAULT true NOT NULL,
	"keyframe_r2_key" text NOT NULL,
	"keyframe_url" text,
	"text_embedding" halfvec(1536),
	"visual_embedding" halfvec(1536),
	"fts" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce("scenes"."summary", '')), 'A') || setweight(to_tsvector('english', coalesce("scenes"."transcript", '')), 'B') || setweight(to_tsvector('english', immutable_array_to_string("scenes"."tags", ' ') || ' ' || immutable_array_to_string("scenes"."subjects", ' ')), 'A')) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "publish_log" ADD CONSTRAINT "publish_log_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_log" ADD CONSTRAINT "publish_log_edit_plan_id_edit_plans_id_fk" FOREIGN KEY ("edit_plan_id") REFERENCES "public"."edit_plans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scenes" ADD CONSTRAINT "scenes_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assets_captured_at_idx" ON "assets" USING btree ("captured_at");--> statement-breakpoint
CREATE INDEX "assets_aspect_ratio_idx" ON "assets" USING btree ("aspect_ratio");--> statement-breakpoint
CREATE INDEX "assets_collection_idx" ON "assets" USING btree ("collection");--> statement-breakpoint
CREATE INDEX "assets_project_folder_idx" ON "assets" USING btree ("project_folder");--> statement-breakpoint
CREATE INDEX "assets_status_idx" ON "assets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "assets_media_type_idx" ON "assets" USING btree ("media_type");--> statement-breakpoint
CREATE INDEX "publish_log_scene_id_idx" ON "publish_log" USING btree ("scene_id");--> statement-breakpoint
CREATE INDEX "publish_log_scene_platform_idx" ON "publish_log" USING btree ("scene_id","platform");--> statement-breakpoint
CREATE UNIQUE INDEX "scenes_asset_scene_unique_idx" ON "scenes" USING btree ("asset_id","scene_index");--> statement-breakpoint
CREATE INDEX "scenes_text_emb_idx" ON "scenes" USING hnsw ("text_embedding" halfvec_cosine_ops);--> statement-breakpoint
CREATE INDEX "scenes_visual_emb_idx" ON "scenes" USING hnsw ("visual_embedding" halfvec_cosine_ops);--> statement-breakpoint
CREATE INDEX "scenes_fts_idx" ON "scenes" USING gin ("fts");--> statement-breakpoint
CREATE INDEX "scenes_tags_idx" ON "scenes" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "scenes_subjects_idx" ON "scenes" USING gin ("subjects");--> statement-breakpoint
CREATE INDEX "scenes_asset_id_idx" ON "scenes" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "scenes_visual_score_idx" ON "scenes" USING btree ("visual_score");--> statement-breakpoint
CREATE INDEX "scenes_hook_score_idx" ON "scenes" USING btree ("hook_score");--> statement-breakpoint
CREATE INDEX "scenes_is_usable_idx" ON "scenes" USING btree ("is_usable");