import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { searchMediaRrf } from '@pixel-media-library/db';
import { startTestDb, useTestDb, type TestDb } from '@pixel-media-library/db/testing';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Stands in for the Gemini API and the R2 bucket, and counts what would have cost money. */
class FakeCloud {
  /** File names that get no description. */
  refuse = new Set<string>();
  /** Every batch ends as failed. */
  batchFails = false;
  /** File names whose description is paid for, but is no use. */
  garbage = new Set<string>();
  /** Calls that are refused, which costs nothing: uploads, or the order for a description. */
  refuseCalls: 'uploads' | 'orders' | null = null;
  /** Results are gone, as they are two days after a batch. */
  resultsGone = false;
  /** How many times a batch is still running when asked; the command asks again after 10 seconds. */
  stillRunning = 0;
  /** Names of the files a description was asked for, in order. */
  described: string[] = [];
  /** Every request of any kind, in order. */
  requests: string[] = [];
  /** Called for every description, to change something while a run is on its way. */
  onDescribe = () => {};
  keyframes = new Set<string>();
  isUsable = true;
  private files = new Map<string, string>();
  private results = new Map<string, string>();
  private count = 0;
  private server!: http.Server;
  url = '';

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => this.answer(req, Buffer.concat(chunks), res));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  private answer(req: http.IncomingMessage, body: Buffer, res: http.ServerResponse): void {
    const url = new URL(req.url!, this.url);
    this.requests.push(`${req.method} ${url.pathname}`);
    const json = (value: unknown, headers: Record<string, string> = {}) =>
      res.writeHead(200, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value));

    const isOrder = /:(batchGenerateContent|generateContent)$/.test(url.pathname);
    const isUpload = url.pathname === '/upload/v1beta/files';
    const isResult = url.pathname.endsWith(':download');
    const refused = (isOrder && this.refuseCalls === 'orders') || (isUpload && this.refuseCalls === 'uploads');
    if (refused || (isResult && this.resultsGone)) {
      const error = { code: refused ? 400 : 404, message: refused ? 'Refused' : 'Not found', status: 'X' };
      res.writeHead(error.code, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error }));
    } else if (url.pathname.startsWith('/pixel-media-keyframes')) {
      if (req.method === 'PUT') this.keyframes.add(url.pathname.slice('/pixel-media-keyframes/'.length));
      for (const [, key] of body.toString('utf8').matchAll(/<Key>([^<]+)<\/Key>/g)) this.keyframes.delete(key!);
      res.writeHead(200, { 'Content-Type': 'application/xml' }).end(req.method === 'POST' ? '<DeleteResult/>' : '');
    } else if (url.pathname === '/upload/v1beta/files') {
      json({}, { 'x-goog-upload-url': `${this.url}/upload-data/f${++this.count}` });
    } else if (url.pathname.startsWith('/upload-data/')) {
      const id = url.pathname.split('/').pop()!;
      this.files.set(id, body.toString('utf8'));
      const file = { name: `files/${id}`, uri: `${this.url}/files/${id}`, state: 'ACTIVE' };
      json({ file }, { 'x-goog-upload-status': 'final' });
    } else if (url.pathname.endsWith(':download')) {
      res.writeHead(200).end(this.results.get(url.pathname.split('/').pop()!.replace(':download', '')));
    } else if (url.pathname.endsWith(':batchGenerateContent')) {
      const id = `b${++this.count}`;
      const input = /files\/(f\d+)/.exec(body.toString('utf8'))![1]!;
      const lines = this.files.get(input)!.trim().split('\n').map((l) => JSON.parse(l) as { key: string });
      const out = lines.map((line) => ({ key: line.key, ...this.describe(JSON.stringify(line)) }));
      this.results.set(id, out.map((l) => JSON.stringify(l)).join('\n'));
      json(this.batch(id));
    } else if (url.pathname.startsWith('/v1beta/batches/')) {
      json(this.batch(url.pathname.split('/').pop()!));
      if (this.stillRunning > 0) this.stillRunning--;
    } else if (url.pathname.endsWith(':generateContent')) {
      const { response, error } = this.describe(body.toString('utf8'));
      if (error) res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error }));
      else json(response);
    } else if (url.pathname.endsWith(':batchEmbedContents')) {
      json({ embeddings: [{ values: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)) }] });
    } else {
      json({});
    }
  }

  private batch(id: string) {
    if (this.stillRunning > 0) return { name: `batches/${id}`, metadata: { state: 'BATCH_STATE_RUNNING' } };
    const state = this.batchFails ? 'BATCH_STATE_FAILED' : 'BATCH_STATE_SUCCEEDED';
    return { name: `batches/${id}`, metadata: { state, ...(this.batchFails ? {} : { output: { responsesFile: `files/${id}` } }) } };
  }

  private describe(request: string): { response?: unknown; error?: { message: string } } {
    const name = /file=\\?\\?"([^"\\]+)/.exec(request)![1]!;
    this.described.push(name);
    this.onDescribe();
    if (this.refuse.has(name)) return { error: { message: 'The model gave no answer' } };
    const scene = {
      start_sec: 0,
      end_sec: 1,
      summary: `A plain test picture of ${name}`,
      transcript: '',
      subjects: [],
      tags: ['test'],
      visual_score: 7,
      hook_score: 7,
      has_speech: false,
      is_usable: this.isUsable,
    };
    const text = this.garbage.has(name) ? 'Sorry, I cannot help with that.' : JSON.stringify({ scenes: [scene] });
    return { response: { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: {} } };
  }
}

export interface AssetRow {
  id: string;
  content_hash: string;
  local_path: string;
  project_folder: string;
  collection: string;
  filename: string;
  status: string;
  error_message: string | null;
  other_paths: string[];
}

/** A made-up media folder in a temp directory, and the real command line run against it. Nothing leaves this Mac. */
export class World {
  readonly cloud = new FakeCloud();
  db!: TestDb;
  /** Everything of this test, outside the media folders. */
  dir!: string;
  root!: string;
  roots: string[] = [];

  static async create(): Promise<World> {
    const w = new World();
    w.dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'library-test-')));
    w.root = path.join(w.dir, 'media');
    w.roots = [w.root];
    await fs.mkdir(w.root);
    w.db = await startTestDb();
    useTestDb(w.db.endpoint);
    await w.cloud.start();
    return w;
  }

  async close(): Promise<void> {
    await this.cloud.close();
    await this.db.close();
    await fs.rm(this.dir, { recursive: true, force: true });
  }

  /** Writes a small picture; the same color gives the same content. */
  async photo(relative: string, color: string): Promise<string> {
    return this.make(relative, ['-f', 'lavfi', '-i', `color=c=${color}:s=32x32`, '-frames:v', '1']);
  }

  async video(relative: string, color: string): Promise<string> {
    return this.make(relative, ['-f', 'lavfi', '-i', `color=c=${color}:s=64x64:r=5:d=2`, '-pix_fmt', 'yuv420p']);
  }

  async make(relative: string, ffmpegArgs: string[]): Promise<string> {
    const file = path.resolve(this.root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', ...ffmpegArgs, file]);
    return file;
  }

  async write(relative: string, content: string): Promise<string> {
    const file = path.resolve(this.root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    return file;
  }

  async copy(from: string, relative: string): Promise<string> {
    const file = path.resolve(this.root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.copyFile(from, file);
    return file;
  }

  start(...args: string[]): ChildProcess {
    return spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './src/testing-preload.ts', 'src/cli.ts', ...args],
      {
        cwd: PACKAGE_DIR,
        // Nothing is inherited but PATH: no key and no address of a real service can slip in.
        env: {
          PATH: process.env.PATH,
          HOME: this.dir,
          TMPDIR: this.dir,
          TEST_DB_ENDPOINT: this.db.endpoint,
          PIXEL_MEDIA_WATCH_DELAY_MS: '300',
          PIXEL_MEDIA_CONFIG_PATH: path.join(this.dir, 'config.json'),
          PIXEL_MEDIA_STATE_PATH: path.join(this.dir, 'state.json'),
          MEDIA_ROOTS: this.roots.join(','),
          DATABASE_URL: 'postgresql://test:test@test.invalid/test',
          DATABASE_DIRECT_URL: 'postgresql://test:test@test.invalid/test',
          DATABASE_URL_UNPOOLED: 'postgresql://test:test@test.invalid/test',
          GEMINI_API_KEY: 'test',
          GOOGLE_GEMINI_BASE_URL: this.cloud.url,
          R2_ENDPOINT: this.cloud.url,
          R2_ACCESS_KEY_ID: 'test',
          R2_SECRET_ACCESS_KEY: 'test',
          R2_BUCKET_NAME: 'pixel-media-keyframes',
        },
      },
    );
  }

  async run(...args: string[]): Promise<{ code: number | null; out: string }> {
    const child = this.start(...args);
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    const code = await new Promise<number | null>((r) => child.on('close', r));
    return { code, out };
  }

  /** A sync that has to end well. */
  async sync(...args: string[]): Promise<string> {
    const { code, out } = await this.run('sync', ...args);
    assert.equal(code, 0, out);
    return out;
  }

  /** What the index holds: file, status, number of described scenes, number of "could not be read" notes. */
  async index(): Promise<Record<string, [string, number, number]>> {
    const out: Record<string, [string, number, number]> = {};
    for (const a of await this.assets()) {
      const all = await this.scenes(a.id);
      const described = all.filter((s) => s.text_embedding !== null).length;
      out[path.relative(this.root, a.local_path)] = [a.status, described, all.length - described];
    }
    return out;
  }

  /** Everything a command may change: the local notes, the index, the paid orders and what was sent. */
  async everything() {
    const notes = path.join(this.dir, 'state.json');
    const rows = async (table: string) => (await this.db.pg.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
    return {
      notes: await fs.readFile(notes, 'utf8'),
      savedAt: (await fs.stat(notes)).mtimeMs,
      requests: [...this.cloud.requests],
      assets: await rows('assets'),
      scenes: await rows('scenes'),
      batches: await rows('batch_jobs'),
    };
  }

  /** File names that a search returns, best first. */
  async find(query: string): Promise<string[]> {
    const queryEmbedding = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
    return (await searchMediaRrf({ query, queryEmbedding, collection: 'all' })).map((r) => r.filename);
  }

  async assets(): Promise<AssetRow[]> {
    return (await this.db.pg.query<AssetRow>('SELECT * FROM assets ORDER BY local_path')).rows;
  }

  async scenes(assetId: string) {
    return (
      await this.db.pg.query<{
        scene_index: number;
        summary: string;
        is_usable: boolean;
        keyframe_r2_key: string;
        text_embedding: string | null;
        visual_embedding: string | null;
      }>('SELECT * FROM scenes WHERE asset_id = $1 ORDER BY scene_index', [assetId])
    ).rows;
  }
}
