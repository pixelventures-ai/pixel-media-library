import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';

function getR2Client() {
  const endpoint = process.env.R2_ENDPOINT;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('R2_ENDPOINT, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required.');
  }
  return new S3Client({
    region: 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
}

export function getR2BucketName(): string {
  return process.env.R2_BUCKET_NAME || 'pixel-media-keyframes';
}

export async function uploadKeyframe(
  assetId: string,
  sceneIndex: number,
  jpegBuffer: Buffer,
): Promise<{ key: string; uri: string }> {
  const bucket = getR2BucketName();
  const key = `keyframes/${assetId}/${sceneIndex}.jpg`;
  const client = getR2Client();
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: jpegBuffer,
      ContentType: 'image/jpeg',
      CacheControl: 'private, max-age=31536000, immutable',
    }),
  );
  return { key, uri: `r2://${bucket}/${key}` };
}

export async function listKeyframeKeys(prefix = 'keyframes/'): Promise<string[]> {
  const client = getR2Client();
  const bucket = getR2BucketName();
  const res = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  return (res.Contents ?? []).map((obj) => obj.Key ?? '').filter(Boolean);
}

export async function deleteKeyframes(
  keys: string[],
): Promise<{ deleted: number; errors: string[] }> {
  const clean = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
  if (clean.length === 0) return { deleted: 0, errors: [] };

  const client = getR2Client();
  const bucket = getR2BucketName();
  let deleted = 0;
  const errors: string[] = [];

  for (let i = 0; i < clean.length; i += 1000) {
    const chunk = clean.slice(i, i + 1000);
    try {
      const res = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: chunk.map((Key) => ({ Key })),
            Quiet: true,
          },
        }),
      );
      const chunkErrs = res.Errors ?? [];
      for (const e of chunkErrs) {
        errors.push(`${e.Key ?? 'unknown'}: ${e.Message ?? e.Code ?? 'delete failed'}`);
      }
      deleted += chunk.length - chunkErrs.length;
    } catch (err) {
      errors.push(`chunk[${i}]: ${String(err)}`);
    }
  }

  return { deleted, errors };
}
