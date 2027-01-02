# Pixel Media Library — Agent Instructions (`AGENTS.md`)

## Index everything. Permissions are the customer's job.

Project decision, 2027-01-01. Settled, so it is not raised again.

- **What we build:** the system and the tools that index data into a vector database. People then search it in the Pixel Media app, on a customer's own website, or in tools that others build. The customer points it at folders, and everything in them goes in.
- **The index is 100% complete.** Nothing we build skips, filters, holds back or leaves out data because of what it shows, what it says or what its folder is called. That includes private, personal, HR, payroll, tax, bank, medical, legal, prices, passwords and customer data. An index with gaps cannot be trusted, and then it is no use to anybody.
- **Nothing is dropped silently.** A file that cannot be read still gets its entry, with its name, its folder and the reason. It is counted, shown and tried again.
- **Privacy is held by permissions, never by the tool.** Who may see what is role-based access control, in the place where people search. The customer sets it up and runs it.
- **Compliance is not our subject.** Sessions and sub-agents do not raise the privacy, sensitivity or compliance of the indexed data, do not ask about it, and do not suggest leaving anything out.

What this does not change: our own keys and customers' files stay out of Git, originals are only ever read, a test may run on a sample if it says so, and a bug in permission code is a bug like any other, to report and fix.

## What This Repo Is
Open-source (MIT) AI media indexing, hybrid vector search, remote MCP server, and FFmpeg/FCPXML exporter paired with the **Pixel Media** macOS app (`https://pixelmedia.pixelventures.ai`).

## Monorepo Map
| Path | Package | Purpose |
|---|---|---|
| `packages/shared/` | `@pixel-media-library/shared` | Config loader (`pixel-media.config.json`, `profile.md`), media classification, camera preview and Insta360 `_10_` pair rules, Zod schemas, HMAC webhook helpers, cost estimator + tests |
| `packages/db/` | `@pixel-media-library/db` | Drizzle ORM schema, SQL migrations (`vector`, `pg_trgm`), stateless Neon HTTP client, `searchMediaRrf`, smoke test |
| `packages/indexer/` | `@pixel-media-library/indexer` | Strictly read-only CLI (`scan`, `sync`, `transcribe`, `recover-batch`, `watch`, `status`), FFmpeg/sips wave proxies, local `whisper.cpp` word-level transcripts, Gemini Batch + `gemini-embedding-2`, private R2 keyframe uploader/deleter |
| `packages/mcp-server/` | `@pixel-media-library/mcp-server` | Vercel Next.js App Router Streamable HTTP MCP server (`/api/mcp` + `/api/health`) exposing 8 tools |
| `packages/exporter/` | `@pixel-media-library/exporter` | Zero-polling FFmpeg rough-cut + `.fcpxml` + `edit-plan.json` exporter (zero Remotion dependency) with optional `postExportCommand` hook |
| `scripts/launchd/` | — | macOS `launchd` templates + `install-launchd.sh` / `uninstall-launchd.sh` |
| `.agents/skills/pixel-media-library/` | — | Generic agent skill for MCP search, visual keyframe inspection, transcripts, and exports |

## Non-Negotiable Guardrails
1. **Original media drives are strictly READ-ONLY.** Never write, move, rename, or delete source files on configured `mediaRoots`.
2. **Keep personal config out of Git.** `pixel-media.config.json`, `profile.md`, `.env.local`, and `local/` are gitignored — never commit private paths, studio names, or secrets.
3. **Zero Remotion in public packages.** Keep `packages/exporter` free of `remotion`/`react` dependencies; optional Remotion integrations run externally via `postExportCommand` (e.g., from gitignored `local/remotion/`).
4. **Zero idle Neon Postgres wakeups.** Always use `@neondatabase/serverless` HTTP driver (`neon()`). Never add timer-based DB polling.
5. **Never send raw video to `gemini-embedding-2`.** Embed only extracted JPEG keyframes and scene text summaries.
6. **Keep R2 keyframe bucket private.** Serve keyframes through the MCP server using S3 credentials.
7. **Node 26 `FileHandle` safety:** Always pass a bounded `Buffer` from an explicitly closed handle to `exifr.parse()`, never a raw path.
8. **Schema parity with `pixel-media-app`:** Keep `packages/db/src/schema.ts` and `searchMediaRrf` aligned with `pixel-media-app/PixelMedia/AI/NeonVectorStore.swift`, and the rules for what is an original (`packages/indexer/src/walk.ts`) with its `MediaWalk.swift`.

## Core Commands
```bash
pnpm -r typecheck && pnpm -r test
pnpm --filter @pixel-media-library/mcp-server build
vercel deploy --prod   # Only from a fresh clone with .vercel/project.json copied in: from a working folder the upload can include gitignored files such as local/
pnpm db:migrate && pnpm db:smoke
pnpm index:status --db
pnpm index:scan --dry-run --max-estimated-usd 25
pnpm index:sync --reconcile-only --dry-run
pnpm export:run
```
