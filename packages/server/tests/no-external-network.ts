/**
 * Hermetic test baseline. This file is preloaded before test modules, so tests
 * can still install their own fetch mocks or overwrite individual fake keys.
 */
const originalFetch = globalThis.fetch;

for (const key of Object.keys(process.env)) {
  if (
    key.includes("API_KEY") ||
    key.includes("ACCESS_TOKEN") ||
    key.includes("AUTH_TOKEN") ||
    key.includes("PASSWORD") ||
    key.includes("SECRET") ||
    key === "MODEL_PROXY_DATA_DIR" ||
    key === "MODEL_PROXY_STORAGE_DIR" ||
    key === "MODEL_PROXY_ENV_FILE" ||
    key === "MODEL_PROXY_WEB_ROOT" ||
    key === "MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY"
  ) {
    delete process.env[key];
  }
}

function requestUrl(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof input === "object" && input !== null && "url" in input) {
    const url = (input as { url?: unknown }).url;
    return typeof url === "string" ? url : undefined;
  }
  return undefined;
}

function isLoopback(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

globalThis.fetch = new Proxy(originalFetch, {
  apply(target, thisArg, argumentsList) {
    const rawUrl = requestUrl(argumentsList[0]);
    if (rawUrl !== undefined) {
      const url = new URL(rawUrl, "http://localhost");
      if ((url.protocol === "http:" || url.protocol === "https:") && !isLoopback(url.hostname)) {
        throw new Error(
          `External network access is forbidden in the standard test suite: ${url.origin}${url.pathname}`,
        );
      }
    }
    return Reflect.apply(target, thisArg, argumentsList) as unknown;
  },
}) as typeof fetch;
