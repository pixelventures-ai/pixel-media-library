import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, JobState, Type } from '@google/genai';
import {
  describeTimeOfDay,
  EMBEDDING_DIMENSIONS,
  GEMINI_ANALYSIS_MODEL,
  GEMINI_EMBEDDING_MODEL,
  SceneAnalysisResponseSchema,
  type SceneAnalysisResponse,
} from '@pixel-media-library/shared';

function getAi(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set.');
  return new GoogleGenAI({ apiKey });
}

function isRetryableGeminiError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(err);
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('fetch failed') ||
    msg.toLowerCase().includes('rate limit')
  );
}

async function withRetry<T>(
  fn: () => Promise<T>,
  label: string,
  maxAttempts = 7,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryableGeminiError(err)) {
        throw err;
      }
      const delayMs =
        Math.min(60_000, 2000 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 1000);
      const shortMsg = String(err).slice(0, 140).replace(/\s+/g, ' ');
      console.warn(
        `[retry] ${label} attempt ${attempt}/${maxAttempts} (${shortMsg}); sleeping ${(delayMs / 1000).toFixed(1)}s`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export interface EditorialPromptContext {
  projectFolder: string;
  subFolder: string;
  filename: string;
  mediaType: 'video' | 'photo';
  is360: boolean;
  collection: 'business' | 'personal';
  durationSec: number | null;
  chunkOffsetSec: number;
  capturedAtIso?: string | null;
  gpsLat?: number | null;
  gpsLon?: number | null;
}

export function buildEditorialPrompt(
  ctx: EditorialPromptContext,
  profileMarkdown?: string,
): string {
  const tod = describeTimeOfDay(ctx.capturedAtIso);
  const gpsLine =
    typeof ctx.gpsLat === 'number' && typeof ctx.gpsLon === 'number'
      ? `GPS coordinates: ${ctx.gpsLat.toFixed(4)}, ${ctx.gpsLon.toFixed(4)}`
      : '';

  const contextLines = [
    `Folder context: project="${ctx.projectFolder}", subfolder="${ctx.subFolder || '(root)'}", file="${ctx.filename}", collection="${ctx.collection}".`,
    tod ? `Capture date/time of day: ${tod}.` : '',
    gpsLine,
    ctx.is360
      ? 'Format note: This is 360-degree footage (dual fisheye lenses shown side-by-side for video). Describe what is visible across the whole environment.'
      : '',
    ctx.mediaType === 'video'
      ? `Media type: VIDEO (chunk duration ~${(ctx.durationSec ?? 0).toFixed(1)}s, starting at offset ${ctx.chunkOffsetSec.toFixed(1)}s of the original file).`
      : 'Media type: STILL PHOTO.',
  ]
    .filter(Boolean)
    .join('\n');

  const profileBlock = profileMarkdown?.trim()
    ? `\n\nDomain profile (use this vocabulary and context when accurately recognizing gear, subjects, places, or terminology):\n${profileMarkdown.trim()}`
    : '';

  const instructions =
    ctx.mediaType === 'video'
      ? `Break this video chunk into logical editorial beats/scenes (typically 5–30 seconds each; for short clips under 15 seconds return 1 scene covering 0 to the end of the chunk).
Return timestamps relative to THIS chunk (starting at 0, not offset-adjusted).
Your index will be searched by creators and AI editors looking for specific moments, actions, spoken quotes, subjects, locations, and visual B-roll.
For each scene provide:
- summary: rich, concrete description covering (1) the exact action, moment, or process happening AND any reasoning/explanation demonstrated or spoken, (2) specific objects, gear, products, brands, people, materials, or on-screen text visible or mentioned, and (3) the setting/location and apparent time of day or lighting feel.
- transcript: verbatim spoken transcript in this window (empty string if no clear speech)
- subjects: specific objects, gear, brands, materials, people, activities, products, and locations visible or mentioned
- tags: lowercase searchable keywords covering actions, subjects, gear, brands, setting, framing, and time-of-day
- mood, lighting (include daylight/morning/afternoon/evening/night/indoor/natural), camera_motion
- visual_score (1-10: focus, framing, lighting, usefulness for websites/social/editorial)
- hook_score (1-10: stopping power for the first 3 seconds of a short-form video)
- has_speech (boolean)
- is_usable (false ONLY if lens cap, pocket shot, completely blurry/black, or accidental)`
      : `Analyze this still photo as exactly 1 scene (start_sec: 0, end_sec: 0).
Provide:
- summary: concrete visual description covering what is shown (subjects, action/stage, notable objects, gear/brands, materials, room/location, event, framing, and time of day/lighting feel)
- transcript: ""
- subjects: specific objects, people, gear, brands, materials, activities, and landmarks visible
- tags: lowercase searchable keywords for search, websites, blogs, and social posts (including subjects, setting, framing, and lighting/time of day)
- mood, lighting (include daylight/morning/afternoon/evening/night/indoor/natural), camera_motion: "static"
- visual_score (1-10: sharpness, framing, lighting, editorial quality)
- hook_score (1-10: scroll-stopping appeal)
- has_speech: false
- is_usable (false ONLY if accidental pocket shot, lens cap, or severely blurry/unusable)`;

  return `${contextLines}${profileBlock}\n\n${instructions}`;
}

export const BATCH_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    scenes: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          start_sec: { type: 'NUMBER' },
          end_sec: { type: 'NUMBER' },
          summary: { type: 'STRING' },
          transcript: { type: 'STRING' },
          subjects: { type: 'ARRAY', items: { type: 'STRING' } },
          tags: { type: 'ARRAY', items: { type: 'STRING' } },
          mood: { type: 'STRING' },
          lighting: { type: 'STRING' },
          camera_motion: { type: 'STRING' },
          visual_score: { type: 'INTEGER' },
          hook_score: { type: 'INTEGER' },
          has_speech: { type: 'BOOLEAN' },
          is_usable: { type: 'BOOLEAN' },
        },
        required: [
          'start_sec',
          'end_sec',
          'summary',
          'transcript',
          'subjects',
          'tags',
          'visual_score',
          'hook_score',
          'has_speech',
          'is_usable',
        ],
      },
    },
  },
  required: ['scenes'],
};

export const SDK_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    scenes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start_sec: { type: Type.NUMBER },
          end_sec: { type: Type.NUMBER },
          summary: { type: Type.STRING },
          transcript: { type: Type.STRING },
          subjects: { type: Type.ARRAY, items: { type: Type.STRING } },
          tags: { type: Type.ARRAY, items: { type: Type.STRING } },
          mood: { type: Type.STRING },
          lighting: { type: Type.STRING },
          camera_motion: { type: Type.STRING },
          visual_score: { type: Type.INTEGER },
          hook_score: { type: Type.INTEGER },
          has_speech: { type: Type.BOOLEAN },
          is_usable: { type: Type.BOOLEAN },
        },
        required: [
          'start_sec',
          'end_sec',
          'summary',
          'transcript',
          'subjects',
          'tags',
          'visual_score',
          'hook_score',
          'has_speech',
          'is_usable',
        ],
      },
    },
  },
  required: ['scenes'],
};

export async function uploadProxyToGemini(
  proxyPath: string,
  mimeType: string,
): Promise<{ name: string; uri: string; mimeType: string }> {
  const ai = getAi();
  let file = await withRetry(
    () =>
      ai.files.upload({
        file: proxyPath,
        config: { mimeType },
      }),
    `upload(${path.basename(proxyPath)})`,
  );
  if (!file.name || !file.uri) {
    throw new Error(`Gemini file upload failed for ${proxyPath}`);
  }

  // Wait for video processing to become ACTIVE
  if (mimeType.startsWith('video/')) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (file.state === 'PROCESSING' || !file.state) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for Gemini file processing: ${file.name}`);
      }
      await new Promise((r) => setTimeout(r, 2000));
      const fileName = file.name!;
      file = await withRetry(() => ai.files.get({ name: fileName }), `files.get(${fileName})`);
      if (file.state === 'FAILED') {
        throw new Error(`Gemini file processing failed for ${proxyPath}: ${file.name}`);
      }
    }
  }

  return {
    name: file.name!,
    uri: file.uri!,
    mimeType: file.mimeType ?? mimeType,
  };
}

/** True when a call certainly cost nothing: the service refused it, or was never reached. */
export function wasNotPaid(err: unknown): boolean {
  const { status, cause } = err as { status?: number; cause?: { code?: string } };
  if (status !== undefined) return status >= 400 && status < 500;
  return ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(cause?.code ?? '');
}

/** True when a batch or its result is no longer there. They are kept for about two days. */
export function isNoLongerThere(err: unknown): boolean {
  const { status } = err as { status?: number };
  return status === 404 || (status === 403 && /may not exist/i.test(String(err)));
}

export interface BatchRequestEntry {
  key: string;
  fileUri: string;
  mimeType: string;
  prompt: string;
}

export async function submitGeminiBatch(
  entries: BatchRequestEntry[],
  waveTempDir: string,
  displayName: string,
  /** Wraps the one call that costs money. */
  pay: <T>(call: () => Promise<T>) => Promise<T>,
): Promise<{ batchName: string; jsonlFileName: string; state: string }> {
  const ai = getAi();
  const jsonlPath = path.join(waveTempDir, `${displayName}.jsonl`);
  const lines = entries.map((e) =>
    JSON.stringify({
      key: e.key,
      request: {
        contents: [
          {
            role: 'user',
            parts: [
              { file_data: { file_uri: e.fileUri, mime_type: e.mimeType } },
              { text: e.prompt },
            ],
          },
        ],
        generationConfig: {
          mediaResolution: 'MEDIA_RESOLUTION_LOW',
          responseMimeType: 'application/json',
          responseSchema: BATCH_RESPONSE_SCHEMA,
        },
      },
    }),
  );
  await fs.writeFile(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

  const jsonlUpload = await ai.files.upload({
    file: jsonlPath,
    config: { mimeType: 'application/jsonl' },
  });
  if (!jsonlUpload.name) {
    throw new Error('Failed to upload batch JSONL to Gemini Files API');
  }

  let batch;
  try {
    const src = { fileName: jsonlUpload.name };
    batch = await pay(() => ai.batches.create({ model: GEMINI_ANALYSIS_MODEL, src, config: { displayName } }));
  } catch (err) {
    await ai.files.delete({ name: jsonlUpload.name }).catch(() => {});
    throw err;
  }
  if (!batch.name) {
    throw new Error('Gemini batches.create did not return a batch job name');
  }
  return {
    batchName: batch.name,
    jsonlFileName: jsonlUpload.name,
    state: String(batch.state ?? 'JOB_STATE_PENDING'),
  };
}

export interface BatchResultEntry {
  key: string;
  parsed: SceneAnalysisResponse | null;
  error?: string;
  inputTokens: number;
  outputTokens: number;
}

export async function getGeminiBatchStatus(batchName: string) {
  const ai = getAi();
  return withRetry(() => ai.batches.get({ name: batchName }), `batches.get(${batchName})`);
}

export function isTerminalBatchState(state: string | undefined): boolean {
  return (
    state === JobState.JOB_STATE_SUCCEEDED ||
    state === JobState.JOB_STATE_FAILED ||
    state === JobState.JOB_STATE_CANCELLED ||
    state === JobState.JOB_STATE_EXPIRED
  );
}

export function extractResponseText(
  parts?: Array<{
    text?: string;
    thought?: boolean;
    functionCall?: unknown;
    functionResponse?: unknown;
  }>,
): string {
  if (!parts || parts.length === 0) return '';

  const trailingParts: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (!p || p.thought === true || p.functionCall || p.functionResponse || typeof p.text !== 'string') {
      break;
    }
    trailingParts.push(p.text);
  }
  trailingParts.reverse();
  const trailing = trailingParts.join('');
  if (trailing.trim()) {
    try {
      JSON.parse(trailing);
      return trailing;
    } catch {
      // Fall through to check concatenated non-thought text parts
    }
  }

  const allNonThought = parts
    .filter((p) => p && p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
  if (allNonThought.trim()) {
    try {
      JSON.parse(allNonThought);
      return allNonThought;
    } catch {
      // Fall through to raw fallback
    }
  }

  return trailing.trim() ? trailing : allNonThought;
}

export async function downloadAndParseBatchResults(
  outputFileName: string,
  waveTempDir: string,
): Promise<BatchResultEntry[]> {
  const ai = getAi();
  const outPath = path.join(waveTempDir, 'batch-results.jsonl');
  await withRetry(
    () =>
      ai.files.download({
        file: outputFileName,
        downloadPath: outPath,
      }),
    `files.download(${outputFileName})`,
  );

  const raw = await fs.readFile(outPath, 'utf8');
  const results: BatchResultEntry[] = [];

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const obj = JSON.parse(trimmed) as {
      key?: string;
      error?: { message?: string };
      response?: {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              functionCall?: unknown;
              functionResponse?: unknown;
            }>;
          };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          toolUsePromptTokenCount?: number;
          cachedContentTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
        };
      };
    };

    const key = obj.key ?? '';
    if (obj.error) {
      results.push({
        key,
        parsed: null,
        error: obj.error.message ?? JSON.stringify(obj.error),
        inputTokens: 0,
        outputTokens: 0,
      });
      continue;
    }

    const usage = obj.response?.usageMetadata;
    const inputTokens =
      (usage?.promptTokenCount ?? 0) + (usage?.toolUsePromptTokenCount ?? 0);
    const outputTokens =
      (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
    const text = extractResponseText(obj.response?.candidates?.[0]?.content?.parts);

    try {
      const json = JSON.parse(text);
      const parsed = SceneAnalysisResponseSchema.parse(json);
      results.push({ key, parsed, inputTokens, outputTokens });
    } catch (err) {
      results.push({
        key,
        parsed: null,
        error: `Invalid scene JSON for key=${key}: ${String(err)} | raw=${text.slice(0, 200)}`,
        inputTokens,
        outputTokens,
      });
    }
  }

  return results;
}

export async function analyzeRealtime(
  fileUri: string,
  mimeType: string,
  prompt: string,
): Promise<{ parsed: SceneAnalysisResponse; inputTokens: number; outputTokens: number }> {
  const ai = getAi();
  const res = await ai.models.generateContent({
    model: GEMINI_ANALYSIS_MODEL,
    contents: [
      {
        role: 'user',
        parts: [
          { fileData: { fileUri, mimeType } },
          { text: prompt },
        ],
      },
    ],
    config: {
      mediaResolution: 'MEDIA_RESOLUTION_LOW' as never,
      responseMimeType: 'application/json',
      responseSchema: SDK_RESPONSE_SCHEMA,
    },
  });
  const parts = res.candidates?.[0]?.content?.parts as
    | Array<{
        text?: string;
        thought?: boolean;
        functionCall?: unknown;
        functionResponse?: unknown;
      }>
    | undefined;
  const text = extractResponseText(parts) || (res.text ?? '');
  const parsed = SceneAnalysisResponseSchema.parse(JSON.parse(text));
  const usage = res.usageMetadata as
    | {
        promptTokenCount?: number;
        toolUsePromptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
      }
    | undefined;
  return {
    parsed,
    inputTokens: (usage?.promptTokenCount ?? 0) + (usage?.toolUsePromptTokenCount ?? 0),
    outputTokens:
      (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
  };
}

export async function embedSceneText(text: string): Promise<number[]> {
  const ai = getAi();
  const res = await withRetry(
    () =>
      ai.models.embedContent({
        model: GEMINI_EMBEDDING_MODEL,
        contents: text,
        config: {
          outputDimensionality: EMBEDDING_DIMENSIONS,
          taskType: 'RETRIEVAL_DOCUMENT',
        },
      }),
    'embedSceneText',
  );
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`Expected ${EMBEDDING_DIMENSIONS}-dim text embedding, got ${values?.length}`);
  }
  return values;
}

export async function embedKeyframeImage(jpegBuffer: Buffer): Promise<number[]> {
  const ai = getAi();
  const res = await withRetry(
    () =>
      ai.models.embedContent({
        model: GEMINI_EMBEDDING_MODEL,
        contents: [
          {
            inlineData: {
              mimeType: 'image/jpeg',
              data: jpegBuffer.toString('base64'),
            },
          },
        ],
        config: {
          outputDimensionality: EMBEDDING_DIMENSIONS,
        },
      }),
    'embedKeyframeImage',
  );
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`Expected ${EMBEDDING_DIMENSIONS}-dim image embedding, got ${values?.length}`);
  }
  return values;
}

export async function deleteGeminiFiles(fileNames: string[]): Promise<{ deleted: number; errors: string[] }> {
  const ai = getAi();
  let deleted = 0;
  const errors: string[] = [];
  for (const name of [...new Set(fileNames.filter(Boolean))]) {
    try {
      await ai.files.delete({ name });
      deleted += 1;
    } catch (err) {
      errors.push(`${name}: ${String(err)}`);
    }
  }
  return { deleted, errors };
}

export async function listGeminiFileNames(): Promise<string[]> {
  const ai = getAi();
  const pager = await ai.files.list({ config: { pageSize: 50 } });
  const names: string[] = [];
  for await (const f of pager) {
    if (f.name) names.push(f.name);
  }
  return names;
}
