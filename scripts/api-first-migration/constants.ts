export const RETIRED_PROVIDER_TYPES = new Set([
  "codex",
  "codex-oauth",
  "supergrok",
  "prism-astra",
  "kimi-web",
  "deepseek-web",
  "opencode",
]);

export const RETIRED_PROVIDER_NAMES = new Set(RETIRED_PROVIDER_TYPES);

/**
 * Deliberately prefix-based only for consumer/subscription integrations.
 * In particular, there is no bare KIMI_ or DEEPSEEK_ prefix here: official
 * KIMI_API_KEY and DEEPSEEK_API_KEY credentials must survive unchanged.
 */
export const RETIRED_ENV_PREFIXES = [
  "CODEX_",
  "SUPERGROK_",
  "PRISM_",
  "KIMI_WORKER_",
  "KIMI_WEB_",
  "DEEPSEEK_WEB_",
  "DSWEB_",
  "CHATGPT_",
  "OPENCODE_",
] as const;

export const PREPARE_CONFIRMATION = "API_FIRST_PREPARE";
export const FINALIZE_CONFIRMATION = "API_FIRST_FINALIZE";
export const DECISIONS_VERSION = 1;
export const MANIFEST_VERSION = 1;

export function isRetiredEnvKey(key: string): boolean {
  return RETIRED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}
