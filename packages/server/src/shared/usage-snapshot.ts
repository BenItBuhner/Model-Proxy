/** Build a usage snapshot from real upstream token counts (never estimated). */
export function usageSnapshotFromCounts(counts: {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptTokensEstimated: boolean;
  completionTokensEstimated: boolean;
  cacheReadTokens: undefined;
  cacheCreationTokens: undefined;
  cachedTokens: undefined;
} {
  return {
    ...counts,
    promptTokensEstimated: false,
    completionTokensEstimated: false,
    cacheReadTokens: undefined,
    cacheCreationTokens: undefined,
    cachedTokens: undefined,
  };
}
