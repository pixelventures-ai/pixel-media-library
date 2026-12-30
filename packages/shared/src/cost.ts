// Pricing basis (Dec 2026):
// gemini-helium Batch API (50% off): $0.75 / 1M input, $3.75 / 1M output
// gemini-helium Standard API:        $1.50 / 1M input, $7.50 / 1M output
// gemini-embedding-2:                $0.20 / 1M text tokens, ~$0.00012 per 720p JPEG keyframe

export const HELIUM_BATCH_INPUT_PER_M = 0.75;
export const HELIUM_BATCH_OUTPUT_PER_M = 3.75;
export const HELIUM_STD_INPUT_PER_M = 1.5;
export const HELIUM_STD_OUTPUT_PER_M = 7.5;
export const EMBED_TEXT_PER_M = 0.2;
export const EMBED_IMAGE_USD = 0.00012;

export interface CostEstimateInputItem {
  mediaType: 'video' | 'photo';
  durationSec?: number | null;
}

export interface CostEstimateResult {
  inputTokens: number;
  outputTokens: number;
  analysisUsd: number;
  embeddingUsd: number;
  totalUsd: number;
}

export function estimateIndexCostUsd(
  items: CostEstimateInputItem[],
  mode: 'batch' | 'realtime' = 'batch',
): CostEstimateResult {
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedScenes = 0;

  for (const item of items) {
    if (item.mediaType === 'photo') {
      inputTokens += 350;
      outputTokens += 240;
      estimatedScenes += 1;
    } else {
      const dur = Math.max(1, item.durationSec ?? 10);
      inputTokens += Math.round(dur * 95) + 300;
      const scenes = Math.max(1, Math.ceil(dur / 15));
      outputTokens += scenes * 260;
      estimatedScenes += scenes;
    }
  }

  const inRate = mode === 'batch' ? HELIUM_BATCH_INPUT_PER_M : HELIUM_STD_INPUT_PER_M;
  const outRate = mode === 'batch' ? HELIUM_BATCH_OUTPUT_PER_M : HELIUM_STD_OUTPUT_PER_M;
  const analysisUsd = (inputTokens / 1_000_000) * inRate + (outputTokens / 1_000_000) * outRate;
  const textEmbedTokens = estimatedScenes * 160;
  const embeddingUsd = (textEmbedTokens / 1_000_000) * EMBED_TEXT_PER_M + estimatedScenes * EMBED_IMAGE_USD;

  return {
    inputTokens,
    outputTokens,
    analysisUsd: Number(analysisUsd.toFixed(6)),
    embeddingUsd: Number(embeddingUsd.toFixed(6)),
    totalUsd: Number((analysisUsd + embeddingUsd).toFixed(6)),
  };
}

export function calculateActualCostUsd(
  inputTokens: number,
  outputTokens: number,
  sceneCount: number,
  mode: 'batch' | 'realtime' = 'batch',
): number {
  const inRate = mode === 'batch' ? HELIUM_BATCH_INPUT_PER_M : HELIUM_STD_INPUT_PER_M;
  const outRate = mode === 'batch' ? HELIUM_BATCH_OUTPUT_PER_M : HELIUM_STD_OUTPUT_PER_M;
  const analysisUsd = (inputTokens / 1_000_000) * inRate + (outputTokens / 1_000_000) * outRate;
  const embeddingUsd = (sceneCount * 160 / 1_000_000) * EMBED_TEXT_PER_M + sceneCount * EMBED_IMAGE_USD;
  return Number((analysisUsd + embeddingUsd).toFixed(6));
}
