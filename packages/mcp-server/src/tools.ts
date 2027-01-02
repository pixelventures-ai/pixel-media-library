import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GoogleGenAI } from '@google/genai';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assets, editPlans, getDb, getSql, publishLog, scenes, searchMediaRrf } from '@pixel-media-library/db';
import {
  CreateEditPlanInputSchema,
  EditPlanPlatformSchema,
  EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_MODEL,
  SearchMediaInputSchema,
  signWebhookPayload,
  WEBHOOK_SIGNATURE_HEADER,
} from '@pixel-media-library/shared';

function getAi(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');
  return new GoogleGenAI({ apiKey });
}

function getR2Client(): S3Client {
  const endpoint = process.env.R2_ENDPOINT;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 credentials are not configured');
  }
  return new S3Client({
    region: 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
}

async function fetchKeyframeBase64(r2Key: string): Promise<string> {
  const bucket = process.env.R2_BUCKET_NAME || 'pixel-media-keyframes';
  const client = getR2Client();
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: r2Key }));
  if (!res.Body) throw new Error(`Empty R2 body for key ${r2Key}`);
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes).toString('base64');
}

async function embedQueryText(query: string): Promise<number[]> {
  const ai = getAi();
  const res = await ai.models.embedContent({
    model: GEMINI_EMBEDDING_MODEL,
    contents: query,
    config: {
      outputDimensionality: EMBEDDING_DIMENSIONS,
      taskType: 'RETRIEVAL_QUERY',
    },
  });
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`Invalid query embedding dimensions: ${values?.length}`);
  }
  return values;
}

async function dispatchRenderWebhook(editPlanId: string): Promise<{
  dispatched: boolean;
  note: string;
}> {
  const webhookUrl = process.env.RENDER_WEBHOOK_URL?.trim();
  const secret = process.env.RENDER_WEBHOOK_SECRET?.trim();
  if (!webhookUrl || !secret) {
    return {
      dispatched: false,
      note: 'Plan approved — run pnpm export:run on local machine when ready (RENDER_WEBHOOK_URL not configured).',
    };
  }
  const rawBody = JSON.stringify({ edit_plan_id: editPlanId });
  const signature = signWebhookPayload(rawBody, secret);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      return { dispatched: true, note: `Webhook dispatched (${res.status}) to local export worker.` };
    }
    return {
      dispatched: false,
      note: `Plan approved — webhook returned HTTP ${res.status}. Run pnpm export:run on local machine when ready.`,
    };
  } catch (err) {
    return {
      dispatched: false,
      note: `Plan approved — local machine webhook unreachable (${String(err)}). Run pnpm export:run when ready.`,
    };
  }
}

function compactJson(obj: unknown, maxBytes = 7800): string {
  const s = JSON.stringify(obj);
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  if (Array.isArray((obj as { results?: unknown[] }).results)) {
    const clone = { ...(obj as { results: unknown[] }) };
    while (clone.results.length > 1 && Buffer.byteLength(JSON.stringify(clone), 'utf8') > maxBytes) {
      clone.results = clone.results.slice(0, -1);
    }
    return JSON.stringify(clone);
  }
  return s.slice(0, maxBytes);
}

export function createMediaLibraryMcpServer(): McpServer {
  const server = new McpServer({
    name: 'pixel-media-library',
    version: '0.1.0',
  });

  server.tool(
    'search_media',
    'Hybrid semantic + visual + keyword search over the Pixel Media Library. Excludes personal-tagged media by default unless collection="personal" or "all". Returns compact rows (<8 KB) with read-only local_path, other_paths (further places of the same file), timestamps, scores, and tags. Unusable shots and files that could not be read are included with is_usable=false; pass include_unusable=false to leave them out.',
    SearchMediaInputSchema.shape,
    async (args) => {
      const parsed = SearchMediaInputSchema.parse(args);
      const queryEmbedding = await embedQueryText(parsed.query);
      const rows = await searchMediaRrf({
        query: parsed.query,
        queryEmbedding,
        mediaType: parsed.media_type,
        collection: parsed.collection,
        projectFolder: parsed.project_folder,
        aspectRatio: parsed.aspect_ratio,
        minVisualScore: parsed.min_visual_score,
        minHookScore: parsed.min_hook_score,
        unusedOnPlatform: parsed.unused_on_platform,
        dateFrom: parsed.date_from,
        dateTo: parsed.date_to,
        includeUnusable: parsed.include_unusable,
        limit: parsed.limit,
      });

      const results = rows.map((r) => ({
        scene_id: r.scene_id,
        asset_id: r.asset_id,
        local_path: r.local_path,
        other_paths: r.other_paths,
        filename: r.filename,
        project_folder: r.project_folder,
        collection: r.collection,
        media_type: r.media_type,
        is_360: r.is_360,
        aspect_ratio: r.aspect_ratio,
        width: r.width,
        height: r.height,
        duration_sec: r.duration_sec,
        captured_at: r.captured_at,
        start_sec: r.start_sec,
        end_sec: r.end_sec,
        summary: r.summary.slice(0, 220),
        transcript: r.transcript.slice(0, 200),
        tags: (r.tags ?? []).slice(0, 8),
        visual_score: r.visual_score,
        hook_score: r.hook_score,
        is_usable: r.is_usable,
        times_published: r.times_published,
        score: r.rrf_score,
      }));

      return {
        content: [
          {
            type: 'text',
            text: compactJson({
              query: parsed.query,
              collection: parsed.collection,
              count: results.length,
              results,
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'inspect_keyframes',
    'Fetch private Cloudflare R2 JPEG keyframes for up to 8 scene_ids so you can visually verify framing, lighting, visual detail, and quality before picking shots for a website, blog, or social video.',
    {
      scene_ids: z.array(z.string().uuid()).min(1).max(8),
    },
    async ({ scene_ids }) => {
      const db = getDb();
      const rows = await db
        .select({
          sceneId: scenes.id,
          assetId: assets.id,
          filename: assets.filename,
          localPath: assets.localPath,
          projectFolder: assets.projectFolder,
          collection: assets.collection,
          startSec: scenes.startSec,
          endSec: scenes.endSec,
          summary: scenes.summary,
          visualScore: scenes.visualScore,
          hookScore: scenes.hookScore,
          keyframeR2Key: scenes.keyframeR2Key,
        })
        .from(scenes)
        .innerJoin(assets, eq(assets.id, scenes.assetId))
        .where(inArray(scenes.id, scene_ids));

      const fetched = await Promise.all(
        rows.map(async (r) => ({
          row: r,
          // A file that could not be read has an entry without a picture.
          b64: r.keyframeR2Key ? await fetchKeyframeBase64(r.keyframeR2Key) : null,
        })),
      );

      const content: Array<
        { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
      > = [];

      for (const { row, b64 } of fetched) {
        content.push({
          type: 'text',
          text: `${row.filename} (${row.projectFolder}, ${row.collection}) [${row.startSec.toFixed(1)}s–${row.endSec.toFixed(1)}s] visual=${row.visualScore} hook=${row.hookScore} scene_id=${row.sceneId}\n${row.summary}\npath: ${row.localPath}${b64 === null ? '\n(no preview picture)' : ''}`,
        });
        if (b64 === null) continue;
        content.push({
          type: 'image',
          data: b64,
          mimeType: 'image/jpeg',
        });
      }

      if (content.length === 0) {
        content.push({ type: 'text', text: 'No matching scenes found for the provided scene_ids.' });
      }

      return { content };
    },
  );

  server.tool(
    'get_asset_details',
    'Get full metadata (local_path, project_folder, collection, codec, dimensions, GPS, captured_at) and compact scene list for a single asset_id.',
    {
      asset_id: z.string().uuid(),
    },
    async ({ asset_id }) => {
      const db = getDb();
      const [asset] = await db.select().from(assets).where(eq(assets.id, asset_id)).limit(1);
      if (!asset) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: 'asset_not_found', asset_id }) }],
        };
      }
      const assetScenes = await db
        .select({
          scene_id: scenes.id,
          scene_index: scenes.sceneIndex,
          start_sec: scenes.startSec,
          end_sec: scenes.endSec,
          summary: scenes.summary,
          transcript: scenes.transcript,
          tags: scenes.tags,
          subjects: scenes.subjects,
          visual_score: scenes.visualScore,
          hook_score: scenes.hookScore,
          is_usable: scenes.isUsable,
        })
        .from(scenes)
        .where(eq(scenes.assetId, asset_id))
        .orderBy(scenes.sceneIndex);

      return {
        content: [
          {
            type: 'text',
            text: compactJson({
              asset: {
                asset_id: asset.id,
                local_path: asset.localPath,
                other_paths: asset.otherPaths,
                relative_path: asset.relativePath,
                project_folder: asset.projectFolder,
                collection: asset.collection,
                filename: asset.filename,
                media_type: asset.mediaType,
                is_360: asset.is360,
                aspect_ratio: asset.aspectRatio,
                width: asset.width,
                height: asset.height,
                fps: asset.fps,
                codec: asset.codec,
                duration_sec: asset.durationSec,
                file_size_bytes: asset.fileSizeBytes,
                captured_at: asset.capturedAt,
                gps_lat: asset.gpsLat,
                gps_lon: asset.gpsLon,
                status: asset.status,
                error_message: asset.errorMessage,
                transcript_model: asset.transcriptModel,
                has_word_timestamps: Boolean(asset.transcriptWords && asset.transcriptWords.length > 0),
                transcript_word_count: asset.transcriptWords?.length ?? 0,
              },
              scenes: assetScenes,
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'get_transcript',
    'Get millisecond-accurate word-level Whisper transcripts for a scene_id or asset_id (with optional start_sec/end_sec window and word pagination so output is always valid JSON).',
    {
      asset_id: z.string().uuid().optional(),
      scene_id: z.string().uuid().optional(),
      start_sec: z.number().min(0).optional(),
      end_sec: z.number().min(0).optional(),
      max_words: z.number().int().min(1).max(600).default(400),
    },
    async ({ asset_id, scene_id, start_sec, end_sec, max_words }) => {
      if (!asset_id && !scene_id) {
        throw new Error('Provide either asset_id or scene_id.');
      }

      const db = getDb();
      if (scene_id) {
        const [row] = await db
          .select({
            sceneId: scenes.id,
            assetId: assets.id,
            filename: assets.filename,
            startSec: scenes.startSec,
            endSec: scenes.endSec,
            transcript: scenes.transcript,
            sceneWords: scenes.transcriptWords,
            assetWords: assets.transcriptWords,
            transcriptModel: assets.transcriptModel,
          })
          .from(scenes)
          .innerJoin(assets, eq(assets.id, scenes.assetId))
          .where(eq(scenes.id, scene_id))
          .limit(1);

        if (!row) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: 'scene_not_found', scene_id }) }],
          };
        }

        const baseWords =
          row.sceneWords && row.sceneWords.length > 0
            ? row.sceneWords
            : (row.assetWords ?? []).filter((w) => {
                const mid = (w.start + w.end) / 2;
                return mid >= Math.max(0, row.startSec - 0.15) && mid <= row.endSec + 0.15;
              });

        const filtered = baseWords.filter((w) => {
          const mid = (w.start + w.end) / 2;
          if (start_sec !== undefined && mid < start_sec) return false;
          if (end_sec !== undefined && mid > end_sec) return false;
          return true;
        });

        const truncated = filtered.length > max_words;
        const pageWords = truncated ? filtered.slice(0, max_words) : filtered;
        const nextStart = truncated ? filtered[max_words]?.start ?? null : null;

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                scene_id: row.sceneId,
                asset_id: row.assetId,
                filename: row.filename,
                start_sec: row.startSec,
                end_sec: row.endSec,
                transcript_model: row.transcriptModel,
                transcript:
                  pageWords.length > 0
                    ? pageWords.map((w) => w.word).join(' ')
                    : row.transcript,
                word_count: pageWords.length,
                total_matching_words: filtered.length,
                truncated,
                next_start_sec: nextStart,
                words: pageWords,
              }),
            },
          ],
        };
      }

      const [asset] = await db
        .select({
          id: assets.id,
          filename: assets.filename,
          durationSec: assets.durationSec,
          transcriptModel: assets.transcriptModel,
          transcriptWords: assets.transcriptWords,
        })
        .from(assets)
        .where(eq(assets.id, asset_id!))
        .limit(1);

      if (!asset) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: 'asset_not_found', asset_id }) }],
        };
      }

      const allWords = asset.transcriptWords ?? [];
      const filtered = allWords.filter((w) => {
        const mid = (w.start + w.end) / 2;
        if (start_sec !== undefined && mid < start_sec) return false;
        if (end_sec !== undefined && mid > end_sec) return false;
        return true;
      });
      const truncated = filtered.length > max_words;
      const pageWords = truncated ? filtered.slice(0, max_words) : filtered;
      const nextStart = truncated ? filtered[max_words]?.start ?? null : null;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              asset_id: asset.id,
              filename: asset.filename,
              duration_sec: asset.durationSec,
              transcript_model: asset.transcriptModel,
              transcript: pageWords.map((w) => w.word).join(' '),
              word_count: pageWords.length,
              total_matching_words: filtered.length,
              truncated,
              next_start_sec: nextStart,
              words: pageWords,
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'get_archive_stats',
    'Get summary statistics of indexed assets, hours of video, photo counts, project folders, top tags, and top unused high-hook scenes.',
    {
      include_personal: z.boolean().default(false),
    },
    async ({ include_personal }) => {
      const neonSql = getSql();
      const [totals] = await neonSql`
        SELECT
          COUNT(*)::int AS total_assets,
          COUNT(*) FILTER (WHERE media_type = 'video')::int AS videos,
          COUNT(*) FILTER (WHERE media_type = 'photo')::int AS photos,
          COUNT(*) FILTER (WHERE is_360 = true)::int AS media_360,
          COUNT(*) FILTER (WHERE collection = 'business')::int AS business_assets,
          COUNT(*) FILTER (WHERE collection = 'personal')::int AS personal_assets,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS could_not_be_read,
          ROUND((COALESCE(SUM(duration_sec) FILTER (WHERE media_type = 'video'), 0) / 3600.0)::numeric, 3)::float8 AS total_hours
        FROM assets
        WHERE ${include_personal}::boolean = true OR collection = 'business'
      `;

      const folders = await neonSql`
        SELECT project_folder, collection::text, COUNT(*)::int AS count
        FROM assets
        WHERE ${include_personal}::boolean = true OR collection = 'business'
        GROUP BY project_folder, collection
        ORDER BY count DESC
        LIMIT 12
      `;

      const topTags = await neonSql`
        SELECT tag, COUNT(*)::int AS count
        FROM scenes s
        INNER JOIN assets a ON a.id = s.asset_id,
             unnest(s.tags) AS tag
        WHERE ${include_personal}::boolean = true OR a.collection = 'business'
        GROUP BY tag
        ORDER BY count DESC
        LIMIT 15
      `;

      const topHooks = await neonSql`
        SELECT s.id AS scene_id, a.filename, a.project_folder, s.hook_score, s.visual_score, LEFT(s.summary, 100) AS summary
        FROM scenes s
        INNER JOIN assets a ON a.id = s.asset_id
        WHERE s.is_usable = true
          AND (${include_personal}::boolean = true OR a.collection = 'business')
          AND NOT EXISTS (SELECT 1 FROM publish_log pl WHERE pl.scene_id = s.id)
        ORDER BY s.hook_score DESC, s.visual_score DESC
        LIMIT 5
      `;

      return {
        content: [
          {
            type: 'text',
            text: compactJson({
              include_personal,
              totals,
              project_folders: folders,
              top_tags: topTags,
              top_unused_hooks: topHooks,
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'create_edit_plan',
    'Create a structured Edit Decision List (EDL) in Neon Postgres referencing verified scene_ids. Optionally auto-approve to trigger the local local export worker.',
    CreateEditPlanInputSchema.shape,
    async (args) => {
      const parsed = CreateEditPlanInputSchema.parse(args);
      const db = getDb();

      // Validate all scene_ids exist
      const sceneIds = [...new Set(parsed.clips.map((c) => c.scene_id))];
      const existingScenes = await db
        .select({ id: scenes.id, assetId: scenes.assetId })
        .from(scenes)
        .where(inArray(scenes.id, sceneIds));
      if (existingScenes.length !== sceneIds.length) {
        const found = new Set(existingScenes.map((s) => s.id));
        const missing = sceneIds.filter((id) => !found.has(id));
        throw new Error(`Unknown scene_id(s): ${missing.join(', ')}`);
      }

      const totalDurationSec = Number(
        parsed.clips
          .reduce((acc, c) => acc + Math.max(0.2, c.trim_end_sec - c.trim_start_sec), 0)
          .toFixed(2),
      );

      const initialStatus = parsed.auto_approve ? 'approved' : 'draft';
      const [inserted] = await db
        .insert(editPlans)
        .values({
          title: parsed.title,
          platform: parsed.platform,
          aspectRatio: parsed.aspect_ratio,
          hookText: parsed.hook_text ?? null,
          captionCopy: parsed.caption_copy ?? null,
          scriptVoiceover: parsed.script_voiceover ?? null,
          clipsJson: parsed.clips,
          status: initialStatus,
        })
        .returning({ id: editPlans.id, status: editPlans.status });

      if (!inserted) throw new Error('Failed to create edit plan');

      let dispatch = null;
      if (parsed.auto_approve) {
        dispatch = await dispatchRenderWebhook(inserted.id);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              edit_plan_id: inserted.id,
              status: inserted.status,
              clip_count: parsed.clips.length,
              total_duration_sec: totalDurationSec,
              dispatch,
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'approve_edit_plan',
    'Approve an edit plan so the local local export worker produces the MP4 + FCPXML timeline. Dispatches an HMAC-signed webhook if configured.',
    {
      edit_plan_id: z.string().uuid(),
    },
    async ({ edit_plan_id }) => {
      const db = getDb();
      const [updated] = await db
        .update(editPlans)
        .set({ status: 'approved', updatedAt: new Date() })
        .where(eq(editPlans.id, edit_plan_id))
        .returning({ id: editPlans.id, title: editPlans.title, status: editPlans.status });

      if (!updated) {
        throw new Error(`Edit plan not found: ${edit_plan_id}`);
      }

      const dispatch = await dispatchRenderWebhook(updated.id);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              edit_plan_id: updated.id,
              title: updated.title,
              status: updated.status,
              ...dispatch,
            }),
          },
        ],
      };
    },
  );

  server.tool(
    'mark_published',
    'Log scenes as published on a platform (website, blog, instagram_reels, tiktok, youtube_shorts, etc.) so AI avoids reusing the same hero shots repeatedly.',
    {
      platform: EditPlanPlatformSchema,
      edit_plan_id: z.string().uuid().optional(),
      scene_ids: z.array(z.string().uuid()).max(50).optional(),
      published_url: z.string().url().optional(),
      notes: z.string().max(500).optional(),
    },
    async ({ platform, edit_plan_id, scene_ids, published_url, notes }) => {
      if (!edit_plan_id && (!scene_ids || scene_ids.length === 0)) {
        throw new Error('Provide either edit_plan_id or at least one scene_id.');
      }

      const db = getDb();
      let idsToLog: string[] = [...(scene_ids ?? [])];

      if (edit_plan_id) {
        const [plan] = await db
          .select()
          .from(editPlans)
          .where(eq(editPlans.id, edit_plan_id))
          .limit(1);
        if (!plan) throw new Error(`Edit plan not found: ${edit_plan_id}`);
        idsToLog.push(...plan.clipsJson.map((c) => c.scene_id));
        await db
          .update(editPlans)
          .set({ status: 'published', updatedAt: new Date() })
          .where(eq(editPlans.id, edit_plan_id));
      }

      idsToLog = [...new Set(idsToLog)];
      if (idsToLog.length > 0) {
        await db.insert(publishLog).values(
          idsToLog.map((sceneId) => ({
            sceneId,
            editPlanId: edit_plan_id ?? null,
            platform,
            publishedUrl: published_url ?? null,
            notes: notes ?? null,
          })),
        );
      }

      const neonSql = getSql();
      const [totalRow] = await neonSql`SELECT COUNT(*)::int AS total FROM publish_log WHERE platform = ${platform}`;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              platform,
              edit_plan_id: edit_plan_id ?? null,
              logged_scenes: idsToLog.length,
              total_published_on_platform: totalRow?.total ?? 0,
            }),
          },
        ],
      };
    },
  );

  // Keep sql import used cleanly for future extensions
  void sql;

  return server;
}
