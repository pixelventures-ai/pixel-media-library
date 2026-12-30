import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from '@pixel-media-library/shared';
import { exportEditPlan } from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env.local') });

const PORT = Number(process.env.RENDER_WEBHOOK_PORT || 4190);
const SECRET = process.env.RENDER_WEBHOOK_SECRET || '';
if (!SECRET) {
  console.error('[export:serve] RENDER_WEBHOOK_SECRET is required.');
  process.exit(1);
}

// In-memory sequential FIFO queue — ZERO Neon DB connections while idle!
const queue: string[] = [];
let busy = false;

async function drainQueue() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length > 0) {
      const planId = queue.shift()!;
      console.log(`[export:serve] Exporting plan ${planId}...`);
      const res = await exportEditPlan(planId);
      console.log(`[export:serve] Done ${planId}:`, res);
    }
  } finally {
    busy = false;
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, queued: queue.length, busy }));
    return;
  }

  if (req.method !== 'POST' || req.url !== '/webhook/render') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const rawBody = Buffer.concat(chunks).toString('utf8');
  const sigHeader = req.headers[WEBHOOK_SIGNATURE_HEADER] as string | undefined;

  const check = verifyWebhookSignature(rawBody, sigHeader, SECRET);
  if (!check.valid) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid signature', reason: check.reason }));
    return;
  }

  let planId = '';
  try {
    const parsed = JSON.parse(rawBody) as { edit_plan_id?: string };
    planId = parsed.edit_plan_id ?? '';
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    return;
  }

  if (!planId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing edit_plan_id' }));
    return;
  }

  queue.push(planId);
  res.writeHead(202, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ accepted: true, edit_plan_id: planId, queued: queue.length }));
  void drainQueue();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[export:serve] Listening on http://127.0.0.1:${PORT}/webhook/render (zero DB polling).`);
});
