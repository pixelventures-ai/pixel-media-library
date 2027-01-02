import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { assets, getDb, scenes } from '@pixel-media-library/db';
import { startTestDb, useTestDb, type TestDb } from '@pixel-media-library/db/testing';
import { createMediaLibraryMcpServer } from './tools.js';

const vec = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
const client = new Client({ name: 'test', version: '1' });
const sceneIds: Record<string, string> = {};
const assetIds: Record<string, string> = {};
let db: TestDb;
/** Stands in for Gemini (query embedding) and R2 (keyframes). */
let cloud: http.Server;

async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  assert.ok(!res.isError, JSON.stringify(res.content));
  return res.content;
}

async function add(
  filename: string,
  status: 'indexed' | 'skipped_unusable' | 'failed',
  scene: Partial<typeof scenes.$inferInsert>,
  otherPaths: string[] = [],
) {
  const [asset] = await getDb()
    .insert(assets)
    .values({
      contentHash: filename,
      localPath: `/media/Oak Street/${filename}`,
      otherPaths,
      mediaRoot: '/media',
      relativePath: `Oak Street/${filename}`,
      projectFolder: 'Oak Street',
      filename,
      mediaType: 'photo',
      status,
      errorMessage: status === 'failed' ? 'the file is empty' : null,
    })
    .returning({ id: assets.id });
  const [row] = await getDb()
    .insert(scenes)
    .values({ assetId: asset!.id, sceneIndex: 0, summary: filename, keyframeR2Key: `keyframes/${filename}`, ...scene })
    .returning({ id: scenes.id });
  assetIds[filename] = asset!.id;
  sceneIds[filename] = row!.id;
}

before(async () => {
  db = await startTestDb();
  useTestDb(db.endpoint);
  cloud = http.createServer((req, res) => {
    req.resume();
    if (req.url!.includes('batchEmbedContents')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ embeddings: [{ values: vec }] }));
    } else {
      res.writeHead(200).end('jpeg');
    }
  });
  await new Promise<void>((r) => cloud.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    GEMINI_API_KEY: 'test',
    GOOGLE_GEMINI_BASE_URL: url,
    R2_ENDPOINT: url,
    R2_ACCESS_KEY_ID: 'test',
    R2_SECRET_ACCESS_KEY: 'test',
  });

  const described = { textEmbedding: vec, visualEmbedding: vec, tags: ['harbor'] };
  await add('sharp.jpg', 'indexed', described, ['/media/Website/front.jpg']);
  await add('blurry.jpg', 'skipped_unusable', { ...described, isUsable: false });
  await add('empty.jpg', 'failed', { keyframeR2Key: '', isUsable: false });

  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMediaLibraryMcpServer().connect(a);
  await client.connect(b);
});
after(async () => {
  await client.close();
  cloud.closeAllConnections();
  await new Promise((r) => cloud.close(r));
  await db.close();
});

describe('MCP tools leave nothing out', () => {
  it('search_media finds unusable and unreadable files unless told not to', async () => {
    const search = async (args: object) => {
      const [text] = await call('search_media', { query: 'Oak Street', ...args });
      const { results } = JSON.parse(text!.text) as {
        results: Array<{ filename: string; is_usable: boolean; other_paths: string[] }>;
      };
      return Object.fromEntries(results.map((r) => [r.filename, [r.is_usable, r.other_paths]]));
    };
    assert.deepEqual(await search({}), {
      'sharp.jpg': [true, ['/media/Website/front.jpg']],
      'blurry.jpg': [false, []],
      'empty.jpg': [false, []],
    });
    assert.deepEqual(Object.keys(await search({ include_unusable: false })), ['sharp.jpg']);
  });

  it('get_archive_stats counts every file and says how many could not be read', async () => {
    const [text] = await call('get_archive_stats', {});
    const stats = JSON.parse(text!.text) as {
      totals: { total_assets: number; could_not_be_read: number };
      project_folders: Array<{ count: number }>;
      top_tags: Array<{ count: number }>;
      top_unused_hooks: Array<{ filename: string }>;
    };
    assert.equal(stats.totals.total_assets, 3);
    assert.equal(stats.totals.could_not_be_read, 1);
    assert.equal(stats.project_folders[0]!.count, 3);
    assert.equal(stats.top_tags[0]!.count, 2);
    assert.deepEqual(stats.top_unused_hooks.map((h) => h.filename), ['sharp.jpg']);
  });

  it('get_asset_details gives every place and the reason a file could not be read', async () => {
    const details = async (name: string) => {
      const [text] = await call('get_asset_details', { asset_id: assetIds[name] });
      return (JSON.parse(text!.text) as { asset: Record<string, unknown> }).asset;
    };
    assert.deepEqual((await details('sharp.jpg')).other_paths, ['/media/Website/front.jpg']);
    assert.equal((await details('empty.jpg')).error_message, 'the file is empty');
  });

  it('inspect_keyframes still shows the other pictures when one file has none', async () => {
    const content = await call('inspect_keyframes', { scene_ids: [sceneIds['sharp.jpg'], sceneIds['empty.jpg']] });
    assert.equal(content.filter((c) => c.type === 'image').length, 1);
    assert.ok(content.some((c) => c.type === 'text' && /empty\.jpg[\s\S]*no preview picture/i.test(c.text)));
  });
});
