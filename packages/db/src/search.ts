import { getSql, toHalfvecLiteral } from './client.js';

export interface SearchMediaQueryParams {
  query: string;
  queryEmbedding: number[];
  /** '360' is every 360 photo and video. Default 'all'. */
  mediaType?: 'all' | 'video' | 'photo' | '360';
  collection?: 'business' | 'personal' | 'all';
  projectFolder?: string;
  aspectRatio?: string;
  minVisualScore?: number;
  minHookScore?: number;
  unusedOnPlatform?: string;
  dateFrom?: string;
  dateTo?: string;
  /** False leaves out scenes marked unusable and files that could not be read. Default true. */
  includeUnusable?: boolean;
  limit?: number;
}

export interface SearchMediaRow {
  scene_id: string;
  asset_id: string;
  local_path: string;
  /** Every further place of the same file. */
  other_paths: string[];
  filename: string;
  project_folder: string;
  collection: 'business' | 'personal';
  media_type: 'video' | 'photo';
  is_360: boolean;
  aspect_ratio: string;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  captured_at: string | null;
  start_sec: number;
  end_sec: number;
  summary: string;
  transcript: string;
  tags: string[];
  visual_score: number;
  hook_score: number;
  is_usable: boolean;
  times_published: number;
  rrf_score: number;
}

/**
 * Reciprocal Rank Fusion (RRF) hybrid search over halfvec(1536) text_embedding,
 * halfvec(1536) visual_embedding, and weighted Postgres full-text search.
 * Runs `SET LOCAL hnsw.iterative_scan = relaxed_order` inside the same HTTP transaction
 * so metadata filters never starve top-K results and Neon keeps zero idle connections.
 *
 * A file that could not be read has an entry without vectors. When the query is in its name or folder, its
 * full-text rank also counts for the two vector lists, or described files would always push it out.
 *
 * When the query is the whole name of a file, with or without its ending, that file comes first. The second lens
 * of a 360 recording (`_10_`) is not indexed next to the first (`_00_`), so its name finds the first.
 */
export async function searchMediaRrf(params: SearchMediaQueryParams): Promise<SearchMediaRow[]> {
  const sql = getSql();
  const firstLens = params.query.replace(/(\d{8}_\d{6})_10_(\d+)/g, '$1_00_$2');
  const vecLiteral = toHalfvecLiteral(params.queryEmbedding);
  const limit = Math.min(25, Math.max(1, params.limit ?? 12));
  const candidateK = Math.max(50, limit * 4);
  const mediaType = params.mediaType ?? 'all';
  const collection = params.collection ?? 'business';
  const projectFolder = params.projectFolder?.trim() || null;
  const aspectRatio = params.aspectRatio?.trim() || null;
  const minVisualScore = params.minVisualScore ?? 1;
  const minHookScore = params.minHookScore ?? null;
  const unusedOnPlatform = params.unusedOnPlatform?.trim() || null;
  const dateFrom = params.dateFrom?.trim() || null;
  const dateTo = params.dateTo?.trim() || null;
  const includeUnusable = params.includeUnusable ?? true;

  const results = await sql.transaction([
    sql`SET LOCAL hnsw.iterative_scan = relaxed_order`,
    sql`
      WITH filtered AS (
        SELECT s.id, s.text_embedding IS NULL AND s.visual_embedding IS NULL AS words_only
        FROM scenes s
        INNER JOIN assets a ON a.id = s.asset_id
        WHERE (${includeUnusable}::boolean = true OR s.is_usable = true)
          AND (${mediaType}::text = 'all' OR a.media_type::text = ${mediaType}::text OR (${mediaType}::text = '360' AND a.is_360))
          AND (${collection}::text = 'all' OR a.collection::text = ${collection}::text)
          AND (
            ${projectFolder}::text IS NULL
            OR a.project_folder ILIKE '%' || ${projectFolder}::text || '%'
            OR EXISTS (
              SELECT 1 FROM unnest(a.other_paths) AS place
              WHERE regexp_replace(replace(place, a.media_root, ''), '/[^/]*$', '') ILIKE '%' || ${projectFolder}::text || '%'
            )
          )
          AND (${aspectRatio}::text IS NULL OR a.aspect_ratio = ${aspectRatio}::text)
          AND s.visual_score >= ${minVisualScore}::smallint
          AND (${minHookScore}::smallint IS NULL OR s.hook_score >= ${minHookScore}::smallint)
          AND (${dateFrom}::timestamptz IS NULL OR a.captured_at >= ${dateFrom}::timestamptz)
          AND (${dateTo}::timestamptz IS NULL OR a.captured_at <= ${dateTo}::timestamptz)
          AND (
            ${unusedOnPlatform}::text IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM publish_log pl
              WHERE pl.scene_id = s.id AND pl.platform = ${unusedOnPlatform}::text
            )
          )
      ),
      text_vec AS (
        SELECT s.id, ROW_NUMBER() OVER (ORDER BY s.text_embedding <=> ${vecLiteral}::halfvec(1536)) AS rnk
        FROM scenes s
        INNER JOIN filtered f ON f.id = s.id
        WHERE s.text_embedding IS NOT NULL
        ORDER BY s.text_embedding <=> ${vecLiteral}::halfvec(1536)
        LIMIT ${candidateK}
      ),
      vis_vec AS (
        SELECT s.id, ROW_NUMBER() OVER (ORDER BY s.visual_embedding <=> ${vecLiteral}::halfvec(1536)) AS rnk
        FROM scenes s
        INNER JOIN filtered f ON f.id = s.id
        WHERE s.visual_embedding IS NOT NULL
        ORDER BY s.visual_embedding <=> ${vecLiteral}::halfvec(1536)
        LIMIT ${candidateK}
      ),
      fts_rank AS (
        SELECT
          s.id,
          ROW_NUMBER() OVER (
            ORDER BY ts_rank_cd(s.fts, websearch_to_tsquery('english', ${params.query})) DESC
          ) AS rnk
        FROM scenes s
        INNER JOIN filtered f ON f.id = s.id
        WHERE websearch_to_tsquery('english', ${params.query}) != ''::tsquery
          AND s.fts @@ websearch_to_tsquery('english', ${params.query})
        LIMIT ${candidateK}
      ),
      folder_boost AS (
        SELECT s.id, CASE WHEN EXISTS (
          SELECT 1 FROM unnest(a.other_paths || a.filename) AS place
          WHERE lower(regexp_replace(place, '^.*/', '')) IN (lower(${params.query}), lower(${firstLens}))
             OR lower(regexp_replace(place, '^.*/|[.][^./]+$', '', 'g')) IN (lower(${params.query}), lower(${firstLens}))
        ) THEN 10 ELSE 1 END AS bonus
        FROM scenes s
        INNER JOIN assets a ON a.id = s.asset_id
        INNER JOIN filtered f ON f.id = s.id
        WHERE a.project_folder ILIKE '%' || ${params.query} || '%'
           OR a.relative_path ILIKE '%' || ${params.query} || '%'
           OR a.relative_path ILIKE '%' || ${firstLens} || '%'
           OR EXISTS (
             SELECT 1 FROM unnest(a.other_paths) AS place
             WHERE replace(place, a.media_root, '') ILIKE '%' || ${params.query} || '%'
           )
      ),
      rrf AS (
        SELECT
          f.id,
          (
            COALESCE(1.0 / (60.0 + tv.rnk), 0.0) * 1.2 +
            COALESCE(1.0 / (60.0 + vv.rnk), 0.0) * 1.0 +
            COALESCE(1.0 / (60.0 + fr.rnk), 0.0) * CASE WHEN f.words_only AND fb.id IS NOT NULL THEN 3.3 ELSE 1.1 END +
            COALESCE(fb.bonus * 0.008, 0.0)
          )::float8 AS score
        FROM filtered f
        LEFT JOIN text_vec tv ON tv.id = f.id
        LEFT JOIN vis_vec vv ON vv.id = f.id
        LEFT JOIN fts_rank fr ON fr.id = f.id
        LEFT JOIN folder_boost fb ON fb.id = f.id
        WHERE tv.id IS NOT NULL OR vv.id IS NOT NULL OR fr.id IS NOT NULL OR fb.id IS NOT NULL
        ORDER BY score DESC
        LIMIT ${limit}
      ),
      pub_counts AS (
        SELECT scene_id, COUNT(*)::int AS cnt
        FROM publish_log
        GROUP BY scene_id
      )
      SELECT
        s.id AS scene_id,
        a.id AS asset_id,
        a.local_path,
        a.other_paths,
        a.filename,
        a.project_folder,
        a.collection,
        a.media_type,
        a.is_360,
        a.aspect_ratio,
        a.width,
        a.height,
        a.duration_sec,
        a.captured_at,
        s.start_sec,
        s.end_sec,
        s.summary,
        LEFT(s.transcript, 240) AS transcript,
        s.tags,
        s.visual_score,
        s.hook_score,
        s.is_usable,
        COALESCE(pc.cnt, 0) AS times_published,
        ROUND(r.score::numeric, 5)::float8 AS rrf_score
      FROM rrf r
      INNER JOIN scenes s ON s.id = r.id
      INNER JOIN assets a ON a.id = s.asset_id
      LEFT JOIN pub_counts pc ON pc.scene_id = s.id
      ORDER BY r.score DESC
    `,
  ]);

  return (results[1] ?? []) as SearchMediaRow[];
}
