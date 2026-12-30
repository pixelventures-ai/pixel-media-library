# Pixel Media Ecosystem Roadmap

Pixel Media starts small and practical — shipping what works today for free with zero ads — and grows in clear stages.

## Stage 1 — Available Today (MVP)
- **Pixel Media macOS App** (Apple Silicon, macOS 14+, Apple signed & notarized):
  - 4-pane dual-tree workspace across external drives, local folders, Apple Photos, and mounted cloud drives (Google Drive for Desktop, iCloud Drive, Dropbox).
  - Native 60 fps Metal 360° viewer (`.insv`/`.insp`) and RAW (`.ARW`/`.DNG`/HEIC) preview.
  - Fast culling (`Backspace` to Trash, `⌘Z` Undo) and cross-drive duplicate finder.
  - Built-in 100% offline AI search (Apple Vision + NaturalLanguage + SQLite SIMD).
  - Direct connection to your cloud **Pixel Media Library** (Neon pgvector + Gemini).
- **Pixel Media Library** (Open Source, MIT):
  - Read-only drive indexer, local `whisper.cpp` word-level transcripts (`$0`), Gemini Batch scene analysis, `gemini-embedding-2`, private Cloudflare R2 keyframes.
  - Remote Streamable HTTP MCP server for Claude, Antigravity, Cursor, and other AI clients.
  - FFmpeg rough-cut + `.fcpxml` + `edit-plan.json` exporter with pluggable `postExportCommand` hook.

## Stage 2 — Deeper Offline AI & Guided Cloud Setup
- **Advanced Local Offline AI:** Optional local LLM / Vision-Language Model indexing via Ollama (and Apple Silicon MLX models) for richer scene descriptions completely offline on capable Macs.
- **Guided In-App Library Builder:** Step-by-step workflow inside Pixel Media to provision and configure your own local or cloud AI database without touching the terminal.
- **Multi-Provider Bring-Your-Own-Cloud:** First-class provider choices across databases (**Neon**, **Supabase**, self-hosted Postgres) and object storage (**Cloudflare R2**, **Backblaze B2**, S3-compatible).
- **Formal Google Cloud OAuth Verification:** Complete Google Cloud restricted-scope verification so users who want direct Google Drive / Google Photos API sync can sign in with one click (in addition to mounted CloudStorage folders).

## Stage 3 — Every Device You Shoot On
- **Windows Desktop App** — Native Windows companion for multi-drive libraries and AI search.
- **Web Interface** — Search and inspect your self-hosted Pixel Media Library from any browser.
- **Mobile (iOS & Android) with On-Device AI** — Search thousands of photos and videos directly on 1–2 TB phones using on-device local AI models (such as Google Edge Gallery–style local runtimes) alongside your desktop/cloud library.
