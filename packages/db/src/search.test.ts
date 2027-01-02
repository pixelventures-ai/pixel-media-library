import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { getDb } from './client.js';
import { assets, scenes } from './schema.js';
import { searchMediaRrf } from './search.js';
import { startTestDb, useTestDb, type TestDb } from './testing.js';

const vec = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));

let db: TestDb;
before(async () => {
  db = await startTestDb();
  useTestDb(db.endpoint);
});
after(() => db.close());
beforeEach(() => db.pg.exec('TRUNCATE assets CASCADE'));

async function addFile(
  relativePath: string,
  asset: Partial<typeof assets.$inferInsert> = {},
  scene: Partial<typeof scenes.$inferInsert> = {},
): Promise<void> {
  const [row] = await getDb()
    .insert(assets)
    .values({
      contentHash: relativePath,
      localPath: `/media/${relativePath}`,
      mediaRoot: '/media',
      relativePath,
      projectFolder: relativePath.split('/')[0]!,
      filename: relativePath.split('/').pop()!,
      mediaType: 'photo',
      status: 'indexed',
      ...asset,
    })
    .returning({ id: assets.id });
  await getDb()
    .insert(scenes)
    .values({
      assetId: row!.id,
      sceneIndex: 0,
      summary: 'A harbor at sunset',
      keyframeR2Key: 'keyframes/x/0.jpg',
      textEmbedding: vec,
      visualEmbedding: vec,
      ...scene,
    });
}

/** The entry of a file that could not be read, as the indexer writes it. */
function addUnreadable(relativePath: string): Promise<void> {
  const filename = relativePath.split('/').pop()!;
  return addFile(
    relativePath,
    { status: 'failed', errorMessage: 'the file is empty' },
    {
      summary: `Could not be read: the file is empty. ${filename} in ${relativePath.split('/')[0]}`,
      subjects: [filename.replace(/\.[^.]+$/, '')],
      keyframeR2Key: '',
      isUsable: false,
      textEmbedding: null,
      visualEmbedding: null,
    },
  );
}

const names = async (params: Partial<Parameters<typeof searchMediaRrf>[0]>) =>
  (await searchMediaRrf({ query: 'harbor', queryEmbedding: vec, ...params })).map((r) => r.filename);

describe('search leaves nothing out', () => {
  it('finds a file that was marked unusable, and says so', async () => {
    await addFile('Pier/blurry.jpg', { status: 'skipped_unusable' }, { isUsable: false, visualScore: 5 });
    await addFile('Pier/sharp.jpg');
    const rows = await searchMediaRrf({ query: 'harbor', queryEmbedding: vec });
    assert.deepEqual(
      rows.map((r) => [r.filename, r.is_usable]).sort(),
      [
        ['blurry.jpg', false],
        ['sharp.jpg', true],
      ],
    );
  });

  it('does not hide a file because of its low visual score, unless the caller asks for a minimum', async () => {
    await addFile('Pier/lens-cap.jpg', { status: 'skipped_unusable' }, { isUsable: false, visualScore: 1 });
    assert.deepEqual(await names({}), ['lens-cap.jpg']);
    assert.deepEqual(await names({ minVisualScore: 5 }), []);
  });

  it('leaves unusable files out only when the caller asks for that', async () => {
    await addFile('Pier/blurry.jpg', { status: 'skipped_unusable' }, { isUsable: false });
    await addFile('Pier/sharp.jpg');
    assert.deepEqual(await names({ includeUnusable: false }), ['sharp.jpg']);
  });

  for (const filename of ['IMG_1234.JPG', 'DSC01234.ARW', 'VID_20260117_142834_00_045.insv', 'Final-cut 3.mov']) {
    it(`finds the unreadable ${filename} by its name, with many better matches around it`, async () => {
      for (let i = 0; i < 40; i++) await addFile(`Pier/described-${i}.jpg`);
      await addUnreadable(`Oak Street/Day 2/${filename}`);
      assert.equal((await names({ query: filename }))[0], filename);
      assert.equal((await names({ query: filename.replace(/\.[^.]+$/, '') }))[0], filename);
    });
  }

  it('does not put unreadable files first when only the words of the notice match', async () => {
    await addUnreadable('Oak Street/IMG_1234.JPG');
    await addFile('Pier/book.jpg', {}, { summary: 'A woman reading on a bench' });
    assert.equal((await names({ query: 'reading' }))[0], 'book.jpg');
  });

  it('finds an unreadable file by its folder name', async () => {
    for (let i = 0; i < 40; i++) await addFile(`Pier/described-${i}.jpg`);
    await addUnreadable('Oak Street/Day 2/IMG_1234.JPG');
    assert.ok((await names({ query: 'Oak Street' })).includes('IMG_1234.JPG'));
    assert.deepEqual(await names({ query: 'anything', projectFolder: 'oak' }), []);
    assert.deepEqual(await names({ query: 'IMG_1234', projectFolder: 'oak' }), ['IMG_1234.JPG']);
  });
});

describe('a file that is in several places', () => {
  const otherPaths = ['/media/Website/Hero/front.jpg', '/backup/Old Jobs/IMG_1.jpg'];

  it('returns every place', async () => {
    await addFile('Pier/IMG_1.jpg', { otherPaths });
    await addFile('Pier/IMG_2.jpg');
    const rows = await searchMediaRrf({ query: 'harbor', queryEmbedding: vec });
    const places = Object.fromEntries(rows.map((r) => [r.filename, r.other_paths]));
    assert.deepEqual(places, { 'IMG_1.jpg': otherPaths, 'IMG_2.jpg': [] });
  });

  it('matches the project folder of every place, but not file names or the drive', async () => {
    await addFile('Pier/IMG_1.jpg', { otherPaths });
    await addFile('Pier/IMG_2.jpg');
    assert.deepEqual(await names({ projectFolder: 'website' }), ['IMG_1.jpg']);
    assert.deepEqual(await names({ projectFolder: 'Old Jobs' }), ['IMG_1.jpg']);
    assert.deepEqual(await names({ projectFolder: 'front' }), []);
    assert.deepEqual(await names({ projectFolder: 'media' }), []);
  });

  it('is found by the name it has in another place as well as by its main name', async () => {
    await addFile('Pier/IMG_2.jpg');
    await addFile('Pier/IMG_1.jpg', { otherPaths });
    assert.equal((await names({ query: 'front.jpg' }))[0], 'IMG_1.jpg');
    assert.equal((await names({ query: 'IMG_1.jpg' }))[0], 'IMG_1.jpg');
  });
});
