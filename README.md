# Pixel Media Library

Open-source AI media indexing, hybrid vector + full-text search, local Whisper word-level transcription, FFmpeg/FCPXML timeline export, and a remote **Model Context Protocol (MCP)** server — built as the companion AI library engine for the free **[Pixel Media](https://pixelmedia.pixelventures.ai)** macOS app.

## How Pixel Media & Pixel Media Library Fit Together

Pixel Media is split into two focused pieces:

| Piece | What it is | Where it lives |
|---|---|---|
| **Pixel Media (macOS App)** | Fast native macOS browser for external drives, Apple Photos, mounted cloud drives, 60 fps Metal 360° (`.insv`/`.insp`) & RAW previews, culling, duplicate finding, and built-in offline AI search. | Free signed & notarized download at **[pixelmedia.pixelventures.ai](https://pixelmedia.pixelventures.ai)** *(app source is closed; public binaries live in [pixel-media-releases](https://github.com/pixelventures-ai/pixel-media-releases))* |
| **Pixel Media Library** *(this repo)* | Open-source (MIT) self-hostable AI backend: scene-level video & photo indexing, local Whisper transcripts, Neon pgvector search database, private Cloudflare R2 keyframes, FFmpeg/FCPXML exporter, and MCP server for Claude / Antigravity / Cursor. | **This repository** (`pixelventures-ai/pixel-media-library`) |

You can use **Pixel Media** on its own with its built-in offline AI search, or connect it to your own **Pixel Media Library** for deep video scene understanding, spoken word transcripts, and remote AI-assistant access via MCP.

## Architecture

- **`packages/shared`** — Media classification, configurable ignore/personal-folder rules, Insta360 `_10_` pair deduplication, Zod schemas, HMAC webhook verification, and cost estimation.
- **`packages/db`** — Drizzle ORM schema + SQL migrations for Neon Postgres (`pgvector` `halfvec(1536)` + `pg_trgm`) and stateless HTTP `searchMediaRrf` (zero idle database wakeups).
- **`packages/indexer`** — Strictly read-only drive scanner (`scan`, `sync`, `transcribe`, `watch`, `status`), FFmpeg/sips wave proxies, local `whisper.cpp` word-level transcripts (`$0`), Gemini Batch scene analysis + `gemini-embedding-2`, and private Cloudflare R2 keyframe storage.
- **`packages/mcp-server`** — Deploy-to-Vercel Next.js App Router Streamable HTTP MCP server (`/api/mcp`, `/api/health`) exposing 8 tools (`search_media`, `inspect_keyframes`, `get_transcript`, `get_asset_details`, `get_archive_stats`, `create_edit_plan`, `approve_edit_plan`, `mark_published`).
- **`packages/exporter`** — Pure FFmpeg clip trim/stitch + Final Cut Pro / DaVinci Resolve `.fcpxml` timeline + `edit-plan.json` manifest exporter, with an optional `postExportCommand` hook.
- **`.agents/skills/pixel-media-library/SKILL.md`** — Agent skill teaching Claude, Antigravity, and other MCP clients how to search, visually inspect keyframes, read transcripts, and export timelines.

## Quick Start

### 1. Prerequisites
- **Node.js 22+** and **pnpm 10+**
- **FFmpeg** (`brew install ffmpeg`)
- Optional for `$0` local word-level transcripts: **`whisper.cpp`** (`brew install whisper-cpp`), with two models in `~/.pixel-media/models/`: a Whisper model such as `ggml-large-v3-turbo-q5_0.bin`, and the speech filter [`ggml-silero-v5.1.2.bin`](https://huggingface.co/ggml-org/whisper-vad). Without the filter, Whisper invents words over machine noise. `pnpm index:transcribe --redo` updates transcripts made with older settings; add `--dry-run` to preview.
- Accounts you own: **Neon Postgres**, **Cloudflare R2** (private bucket), **Google Gemini API**, and **Vercel** (for remote MCP)

### 2. Install & Configure
```bash
git clone https://github.com/pixelventures-ai/pixel-media-library.git
cd pixel-media-library
pnpm install

cp .env.example .env.local
cp pixel-media.config.example.json pixel-media.config.json
cp profile.example.md profile.md   # optional domain/gear vocabulary
```

Edit `.env.local` with your Neon, R2, Gemini, and MCP bearer keys, and edit `pixel-media.config.json` with your read-only `mediaRoots`, `ignoreDirNames`, and `personalPathSegments`. All personal config files (`pixel-media.config.json`, `profile.md`, `.env.local`, and `local/`) are gitignored.

### 3. Initialize Database & Verify
```bash
pnpm db:migrate
pnpm db:smoke
```

### 4. Preview Cost & Index Media (Strictly Read-Only)
```bash
pnpm index:status --db
pnpm index:scan --dry-run --max-estimated-usd 25
pnpm index:scan --wave-max-gb 2 --wave-max-items 50 --max-estimated-usd 25
```

With `--dry-run`, `scan` and `sync` only read. They call no paid service, upload nothing, and leave the database, the local notes and any unfinished batch as they are.

One run at a time works on a library. A second one says which run is at work and since when, and ends without doing anything. The watcher waits and goes on afterwards. Previews, `status` and searches always work. Two runs are only kept apart on macOS.

To do a large library in parts, add `--business-only`, `--projects`, `--path-prefix` or `--limit`. Such a run ends with the number of files it did not take, and `pnpm index:status --db` always says how many files on disk are not in the index yet.

Move, rename, or delete files anytime and reconcile for `$0`:
```bash
pnpm index:sync --reconcile-only --dry-run
pnpm index:sync --reconcile-only
```

#### Nothing is left out
- **A file that cannot be read still gets an entry** with its name, its folder and the reason, so a search finds it. It is tried again on every `scan` and `sync`, and when the watcher starts. A try that costs money is made three times; after that only `pnpm index:sync --retry-failed` tries again.
- **A file in several places is described once** and keeps every place (`other_paths`). When the main one disappears, another becomes the main one for `$0`. The description of a deleted or overwritten file is kept for 30 days.
- **A folder that cannot be opened** is named at the end, and the command exits with an error.
- **Originals are taken, not the copies that programs make of them.** From a Photos library: the originals, and the largest version of a photo whose original is not on this Mac. From a Final Cut or iMovie library: the original media. A camera's small preview (`.lrv`, `.lrf`, `.thm`) is taken when its original is not there. If its name has the date and time, the original is looked for on the whole drive.
- **What is not taken is counted** at the end of every run and in `status`: other kinds of files, system folders, the Trash, links, copies as above, the second lens of a 360 recording (a search for its name finds the recording), and the photos and videos in the folders of your own `ignoreDirNames`.

### 5. Deploy Remote MCP Server & Connect AI Clients
Deploy `packages/mcp-server` to Vercel with your `DATABASE_URL`, `GEMINI_API_KEY`, `R2_*`, and `MCP_API_KEY` environment variables, then connect Antigravity / Claude Code:

```bash
PIXEL_MEDIA_MCP_URL="https://<your-project>.vercel.app/api/mcp" ./scripts/setup-ai-clients.sh
```

Connect the same Neon `DATABASE_URL` and `GEMINI_API_KEY` inside the **Pixel Media** macOS app's **Vector DB Setup Wizard** to search your cloud library right inside the desktop app.

### 6. Exporting Timelines (Optional Remotion Support)
`pnpm export:run` exports trimmed clips, a stitched rough-cut `.mp4`, a Final Cut Pro / DaVinci Resolve `.fcpxml` timeline, and `edit-plan.json` (with word-level Whisper timestamps) to `~/Movies/PixelMedia-Exports/`.

If you want programmatic React video rendering (motion graphics, animated word-synced captions, custom brand templates), install **[Remotion](https://github.com/remotion-dev/remotion)** separately in a gitignored `local/remotion/` folder and point `postExportCommand` in `pixel-media.config.json` at your render script. It receives `PIXEL_MEDIA_MANIFEST_PATH` and `PIXEL_MEDIA_EXPORT_DIR`.

## Security & Privacy Guardrails
- **Original media drives are strictly read-only.** The indexer never writes, moves, renames, or deletes source files.
- **Keep your R2 keyframe bucket private.** Keyframes are fetched server-side with S3 credentials and returned as MCP image blocks.
- **Personal folders are indexed like all others, and left out of a search by default.** Any path segment listed in `personalPathSegments` (default `["personal"]`) is tagged `collection = "personal"` and omitted from `search_media` unless explicitly requested. A file that also has a copy in another folder counts as `business`.

## Before You Share a Library
**Pixel Media Library indexes everything you point it at. Who may see what is yours to set up.**

- Anyone with the MCP key or the database address can search everything that was indexed: descriptions, transcripts, file paths and preview pictures. The `personal` setting only changes what a search shows by default. It is not a lock.
- It does not read or follow the permissions on your original folders. A file that someone cannot open on the drive can still show up in their search.
- For a team or company, put your own sign-in and role-based permissions in the app or website where people search. The index itself stays complete.

## Roadmap & License
See [ROADMAP.md](ROADMAP.md) for planned stages. Licensed under the [MIT License](LICENSE).
