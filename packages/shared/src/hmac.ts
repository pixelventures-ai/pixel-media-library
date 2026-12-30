import crypto from 'node:crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'x-medialibrary-signature';
export const DEFAULT_MAX_SKEW_SEC = 300;

export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): string {
  const hmac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${hmac}`;
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  maxSkewSec: number = DEFAULT_MAX_SKEW_SEC,
): { valid: boolean; reason?: string } {
  if (!signatureHeader) return { valid: false, reason: 'missing_signature' };
  const parts = Object.fromEntries(
    signatureHeader
      .split(',')
      .map((pair) => pair.trim().split('=') as [string, string])
      .filter(([k, v]) => Boolean(k && v)),
  );
  const tStr = parts.t;
  const v1 = parts.v1;
  if (!tStr || !v1) return { valid: false, reason: 'malformed_signature' };

  const timestampSec = Number(tStr);
  if (!Number.isFinite(timestampSec)) return { valid: false, reason: 'invalid_timestamp' };
  if (Math.abs(nowSec - timestampSec) > maxSkewSec) {
    return { valid: false, reason: 'timestamp_expired' };
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const receivedBuf = Buffer.from(v1, 'hex');
  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, reason: 'signature_mismatch' };
  }
  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, reason: 'signature_mismatch' };
  }
  return { valid: true };
}

export function constantTimeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
