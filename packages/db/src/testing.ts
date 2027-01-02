import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';
import { neonConfig } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../drizzle');

export interface TestDb {
  /** Direct access, to set up and check rows. */
  pg: PGlite;
  /** Where the Neon client has to send its requests, see `useTestDb`. */
  endpoint: string;
  close(): Promise<void>;
}

interface NeonQuery {
  query: string;
  params?: unknown[];
}

/** Sends every query of the Neon client in this process to a test database. No live address is left. */
export function useTestDb(endpoint: string): void {
  process.env.DATABASE_URL = 'postgresql://test:test@test.invalid/test';
  neonConfig.fetchEndpoint = endpoint;
}

/** Tests only: a real Postgres engine with pgvector and all migrations, answering like Neon's HTTP endpoint. */
export async function startTestDb(): Promise<TestDb> {
  const pg = await PGlite.create({ extensions: { vector, pg_trgm } });
  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS_DIR });

  // Neon takes and returns every value as plain text, so no type may be converted on the way.
  const { rows: types } = await pg.query<{ oid: number }>('SELECT oid::int AS oid FROM pg_type');
  const asText = {
    rowMode: 'array' as const,
    parsers: Object.fromEntries(types.map((t) => [t.oid, (v: string) => v])),
    serializers: Object.fromEntries(types.map((t) => [t.oid, (v: unknown) => String(v)])),
  };
  const run = async (on: PGlite | Transaction, q: NeonQuery) => {
    const res = await on.query(q.query, q.params ?? [], asText);
    return {
      fields: res.fields,
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
      command: q.query.trim().split(/\s/, 1)[0]!.toUpperCase(),
    };
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as NeonQuery & { queries?: NeonQuery[] };
    try {
      const answer = body.queries
        ? await pg.transaction(async (tx) => {
            const results = [];
            for (const q of body.queries!) results.push(await run(tx, q));
            return { results };
          })
        : await run(pg, body);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
    } catch (err) {
      const message = (err as Error).message;
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  return {
    pg,
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sql`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await pg.close();
    },
  };
}
