---
name: pixel-media-library
description: Search, visually inspect, and assemble photos and videos from a Pixel Media Library using the `pixel-media` MCP server (hybrid Neon pgvector halfvec + private R2 keyframes + local FFmpeg/FCPXML exporter). Use whenever sourcing photos/clips for websites, blogs, case studies, or social media videos, or syncing newly added media into the library.
---

# Pixel Media Library Skill

## Golden Rules
1. **Default to `collection: "business"`.** Folders matching configured `personalPathSegments` (default `personal`) are in the index but left out of a search by default. Only pass `collection: "personal"` or `"all"` if the user explicitly asks for personal footage.
2. **Always visually verify before picking final hero shots.** Call `search_media` first (compact JSON), then call `inspect_keyframes` on the top candidate `scene_id`s to inspect actual framing, lighting, and quality before committing assets to a website, blog, or edit plan.
3. **Never touch or modify original media drives.** Read-only master paths come directly from `local_path` in MCP responses; `other_paths` lists further places of the same file.
4. **Track usage so hero clips don't repeat.** Pass `unused_on_platform` when searching for social media reels, and call `mark_published` after shipping a website page, blog post, or social post.
5. **Load local domain context when available.** If the user has a local `profile.md` in their `pixel-media-library` folder, read it before writing technical scripts, captions, or specs so your terminology matches their gear, brands, and style.

6. **Search returns everything, also what is no use as a shot.** `is_usable: false` marks accidental or black shots and files that could not be read (the summary gives the reason, and there is no keyframe). Pass `include_unusable: false` and a `min_visual_score` when you look for good footage.

## Workflows

### 1. Website / Blog Media Sourcing
1. `search_media({ query, media_type: "photo" | "video" | "all", aspect_ratio, min_visual_score: 7, include_unusable: false })`
2. `inspect_keyframes({ scene_ids: [...] })` (up to 8 at a time)
3. `get_asset_details({ asset_id })` if full codec/dimensions/GPS/scenes are needed
4. Use the verified `local_path` originals, then optionally `mark_published({ platform: "website" | "blog", scene_ids: [...], published_url })`.

### 2. Social Media Video Creation (Reels / TikTok / Shorts)
1. `get_archive_stats()` to check available folders and unused high-hook scenes.
2. `search_media({ query, media_type: "video", aspect_ratio: "9:16", min_hook_score: 7, unused_on_platform: "instagram_reels" })`
3. `inspect_keyframes({ scene_ids: [...] })` to verify framing & lighting.
4. `get_transcript({ scene_id })` (or `{ asset_id, start_sec, end_sec }`) when you need millisecond-accurate word-level Whisper timestamps for tight speech cuts or captions.
5. `create_edit_plan({ title, platform, aspect_ratio: "9:16", hook_text, caption_copy, clips, auto_approve: true })`
6. Run `pnpm export:run` in your `pixel-media-library` repo to export trimmed clips, a stitched rough-cut `.mp4`, a Final Cut Pro / DaVinci Resolve `.fcpxml` timeline, and `edit-plan.json` (plus any optional `postExportCommand` such as a local Remotion project).
7. After publishing, call `mark_published({ edit_plan_id, platform, published_url })`.

### 3. Reorganizing, Syncing, & Local Whisper Transcription
Run inside `pixel-media-library`:
- Check diff & counts: `pnpm index:status --db`
- Reconcile moved, renamed, reorganized, and deleted files (`$0`): `pnpm index:sync --reconcile-only` (add `--dry-run` first to preview)
- Dry-run cost preview for new files: `pnpm index:scan --dry-run --max-estimated-usd 25`
- Index new files + reconcile moves/deletes (runs local Whisper automatically): `pnpm index:sync --max-estimated-usd 25`
- Try files again whose description failed three times (each try costs money): `pnpm index:sync --retry-failed --max-estimated-usd 25`
- Backfill local Whisper word-level transcripts on older indexed videos (`$0`): `pnpm index:transcribe --limit 25`
- Optional always-on watcher (adds, moves, and safe deletes): `./scripts/launchd/install-launchd.sh`
