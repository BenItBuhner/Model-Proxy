/**
 * Switch for the legacy consumer-subscription and browser-session transports
 * (OpenCode Zen, ChatGPT/Codex OAuth, SuperGrok OAuth, Prism/Astra, Kimi Web).
 *
 * They stay on by default so existing local deployments keep working
 * unchanged. Set `MODEL_PROXY_LEGACY_PROVIDERS=off` for an official-API-only
 * server: legacy routes are then skipped by the router, their adapters refuse
 * to build, and the account and worker endpoints are not mounted.
 */
export function legacyProvidersEnabled(): boolean {
  const raw = process.env["MODEL_PROXY_LEGACY_PROVIDERS"]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return true;
  return !["0", "off", "false", "no", "disabled"].includes(raw);
}
