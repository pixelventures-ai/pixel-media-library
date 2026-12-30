ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "transcript_words" jsonb;
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "transcript_model" text;
--> statement-breakpoint
ALTER TABLE "scenes" ADD COLUMN IF NOT EXISTS "transcript_words" jsonb;
