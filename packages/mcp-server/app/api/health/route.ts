import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

/**
 * Lightweight health endpoint — intentionally performs ZERO DB queries
 * so external monitors never wake Neon Postgres from scale-to-zero.
 */
export async function GET() {
  return NextResponse.json({
    ok: true,
    service: 'pixel-media-library-mcp',
    timestamp: new Date().toISOString(),
  });
}
