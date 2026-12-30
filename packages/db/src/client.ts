import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import * as schema from './schema.js';

export type DbClient = ReturnType<typeof createDb>;

function resolveUrl(preferDirect = false): string {
  const url = preferDirect
    ? process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL
    : process.env.DATABASE_URL || process.env.DATABASE_DIRECT_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set.');
  }
  return url;
}

function createSql(preferDirect = false) {
  return neon(resolveUrl(preferDirect));
}

function createDb(preferDirect = false) {
  const sqlClient = createSql(preferDirect);
  return drizzle(sqlClient, { schema });
}

let _sql: ReturnType<typeof createSql> | null = null;
let _db: DbClient | null = null;

export function getSql() {
  if (!_sql) _sql = createSql(false);
  return _sql;
}

export function getDb(): DbClient {
  if (!_db) _db = createDb(false);
  return _db;
}

export function getDirectSql() {
  return createSql(true);
}

export function toHalfvecLiteral(values: number[]): string {
  return `[${values.map((v) => (Number.isFinite(v) ? v.toFixed(6) : '0')).join(',')}]`;
}
