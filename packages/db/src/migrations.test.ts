import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';

const folder = new URL('../drizzle/', import.meta.url);
const read = (name: string) => fs.readFile(new URL(name, folder), 'utf8');

it('lists every migration file, oldest first, or the migrator would pass over the new one', async () => {
  const { entries } = JSON.parse(await read('meta/_journal.json')) as { entries: { tag: string; when: number }[] };
  const files = (await fs.readdir(folder)).filter((f) => f.endsWith('.sql')).sort();
  assert.deepEqual(entries.map((e) => `${e.tag}.sql`), files);
  assert.deepEqual(entries.map((e) => e.when), entries.map((e) => e.when).sort((a, b) => a - b));
});

it('adds other_paths to a library that already has files, and can run twice', async () => {
  const pg = await PGlite.create({ extensions: { vector, pg_trgm } });
  for (const f of ['0000_extensions.sql', '0001_schema.sql', '0002_whisper_transcripts.sql']) await pg.exec(await read(f));
  await pg.exec(`INSERT INTO assets (content_hash, local_path, media_root, relative_path, project_folder, filename, media_type)
    VALUES ('h', '/m/a.jpg', '/m', 'a.jpg', 'm', 'a.jpg', 'photo')`);
  await pg.exec(await read('0003_other_paths.sql'));
  await pg.exec(await read('0003_other_paths.sql'));
  assert.deepEqual((await pg.query('SELECT filename, other_paths FROM assets')).rows, [
    { filename: 'a.jpg', other_paths: [] },
  ]);
  await pg.close();
});
