import crypto from 'node:crypto';
import fs from 'node:fs/promises';

const SAMPLE_SIZE = 64 * 1024; // 64 KiB

/**
 * Fast, strictly read-only content fingerprint:
 * SHA-256 of (8-byte big-endian file size + first 64KB + middle 64KB + last 64KB),
 * or full file if <= 256KB. Reads at most 192KB even for 20GB .insv videos (~1-2ms).
 */
export async function computeContentHash(filePath: string, knownSize?: number): Promise<{
  hash: string;
  size: number;
  mtimeMs: number;
}> {
  const stat = await fs.stat(filePath);
  const size = knownSize ?? stat.size;
  const hasher = crypto.createHash('sha256');
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeBigUInt64BE(BigInt(size), 0);
  hasher.update(sizeBuf);

  const fd = await fs.open(filePath, 'r');
  try {
    if (size <= SAMPLE_SIZE * 4) {
      const buf = Buffer.alloc(size);
      const { bytesRead } = await fd.read(buf, 0, size, 0);
      hasher.update(buf.subarray(0, bytesRead));
    } else {
      const buf = Buffer.alloc(SAMPLE_SIZE);
      // First 64KB
      let r = await fd.read(buf, 0, SAMPLE_SIZE, 0);
      hasher.update(buf.subarray(0, r.bytesRead));
      // Middle 64KB
      const midOffset = Math.floor(size / 2) - Math.floor(SAMPLE_SIZE / 2);
      r = await fd.read(buf, 0, SAMPLE_SIZE, midOffset);
      hasher.update(buf.subarray(0, r.bytesRead));
      // Last 64KB
      const endOffset = Math.max(0, size - SAMPLE_SIZE);
      r = await fd.read(buf, 0, SAMPLE_SIZE, endOffset);
      hasher.update(buf.subarray(0, r.bytesRead));
    }
  } finally {
    await fd.close();
  }

  return {
    hash: hasher.digest('hex'),
    size,
    mtimeMs: stat.mtimeMs,
  };
}
