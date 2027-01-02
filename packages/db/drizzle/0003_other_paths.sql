ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "other_paths" text[] DEFAULT '{}'::text[] NOT NULL;
