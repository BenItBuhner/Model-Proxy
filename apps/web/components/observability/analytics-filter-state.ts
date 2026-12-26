import type { ObservabilityFilters } from "@/lib/endpoints";

export interface AnalyticsTextDraft {
  provider: string;
  model: string;
  apiKeyEnvVar: string;
  search: string;
}

export function analyticsTextDraft(filters: ObservabilityFilters): AnalyticsTextDraft {
  return {
    provider: filters.provider ?? "",
    model: filters.model ?? "",
    apiKeyEnvVar: filters.apiKeyEnvVar ?? "",
    search: filters.search ?? "",
  };
}

/** Immediate controls (the cache switch and preset chips) commit the complete
 * current text draft as well as their own change. Pending debounces therefore
 * cannot be discarded or later overwrite the immediate control. */
export function mergeAnalyticsFilterDraft(
  committed: ObservabilityFilters,
  draft: AnalyticsTextDraft,
  overrides: Partial<ObservabilityFilters> = {},
): ObservabilityFilters {
  return {
    ...committed,
    provider: emptyToUndefined(draft.provider),
    model: emptyToUndefined(draft.model),
    apiKeyEnvVar: emptyToUndefined(draft.apiKeyEnvVar),
    search: emptyToUndefined(draft.search),
    ...overrides,
  };
}

function emptyToUndefined(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
