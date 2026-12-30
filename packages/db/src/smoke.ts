import path from 'node:path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { getDb, getSql, toHalfvecLiteral } from './client.js';
import { assets, scenes } from './schema.js';
import { searchMediaRrf } from './search.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env.local') });

async function main() {
  const sql = getSql();
  const db = getDb();

  const extRows = await sql`
    SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pg_trgm') ORDER BY extname
  `;
  console.log('Extensions:', extRows);

  const testVec = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
  const testHash = `smoke-test-hash-${Date.now()}`;

  const [asset] = await db
    .insert(assets)
    .values({
      contentHash: testHash,
      localPath: '/tmp/smoke-test.jpg',
      mediaRoot: '/tmp',
      relativePath: 'Smoke/smoke-test.jpg',
      projectFolder: 'Smoke',
      collection: 'business',
      filename: 'smoke-test.jpg',
      mediaType: 'photo',
      status: 'indexed',
      indexedModel: 'gemini-helium',
      embeddingModel: 'gemini-embedding-2',
    })
    .returning({ id: assets.id });

  if (!asset) throw new Error('Failed to insert smoke asset');

  try {
    const [scene] = await db
      .insert(scenes)
      .values({
        assetId: asset.id,
        sceneIndex: 0,
        startSec: 0,
        endSec: 0,
        summary: 'Golden hour drone shot over coastal cliffs and harbor boats',
        transcript: '',
        subjects: ['coastal cliffs', 'harbor boats'],
        tags: ['drone', 'sunset', 'coastal'],
        visualScore: 9,
        hookScore: 8,
        keyframeR2Key: 'keyframes/smoke/0.jpg',
        textEmbedding: testVec,
        visualEmbedding: testVec,
      })
      .returning({ id: scenes.id });

    if (!scene) throw new Error('Failed to insert smoke scene');

    const hits = await searchMediaRrf({
      query: 'coastal cliffs harbor boats',
      queryEmbedding: testVec,
      collection: 'business',
      limit: 5,
    });
    console.log('RRF smoke hits:', hits.length, hits[0]?.filename, hits[0]?.rrf_score);
    if (hits.length === 0 || hits[0]?.scene_id !== scene.id) {
      throw new Error('Smoke search did not return the inserted smoke scene');
    }

    const ftsCheck = await sql`SELECT fts::text FROM scenes WHERE id = ${scene.id}`;
    console.log('FTS generated OK:', String(ftsCheck[0]?.fts ?? '').slice(0, 100));

    const vecDimCheck = await sql`SELECT vector_dims(${toHalfvecLiteral(testVec)}::halfvec(1536)) AS dims`;
    console.log('halfvec dims verified:', vecDimCheck[0]?.dims);
  } finally {
    await db.delete(assets).where(eq(assets.id, asset.id));
    console.log('Cleaned up smoke test row.');
  }
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err);
  process.exit(1);
});
