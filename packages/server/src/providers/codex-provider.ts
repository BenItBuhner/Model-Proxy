import type { ProviderCallContext, ResponsesCallArgs } from "./base.ts";
import { OpenAIProvider } from "./openai-provider.ts";

/**
 * ChatGPT subscription transport (the backend the official Codex CLI uses).
 * Credentials are pooled `account:<id>` references resolved per request.
 */
export class CodexProvider extends OpenAIProvider {
  constructor(providerName = "codex") {
    super(providerName);
  }

  protected override openAIRequestHeaders(
    ctx: ProviderCallContext,
    accept: string,
  ): Record<string, string> {
    const client = ctx.clientHeaders ?? {};
    const headers: Record<string, string> = { ...super.openAIRequestHeaders(ctx, accept) };
    // Codex's own per-turn headers (beta features such as remote compaction
    // v2, turn state, window and sub-agent ids, session) pass through so the
    // backend treats the turn exactly as it would without the proxy.
    for (const [rawName, value] of Object.entries(client)) {
      const name = rawName.toLowerCase();
      if (isForwardedCodexHeader(name) && value.length > 0 && value.length <= 2048) {
        headers[name] = value;
      }
    }
    // A real Codex client keeps its own identity (the backend gates newer
    // models and features on the client version); anything else gets the
    // transport's default.
    const clientUa = headerOf(client, "user-agent");
    const isCodexClient = clientUa !== undefined && /^codex[_-]/i.test(clientUa);
    delete headers["user-agent"];
    headers["User-Agent"] = isCodexClient ? clientUa : DEFAULT_USER_AGENT;
    headers["originator"] =
      (isCodexClient ? headerOf(client, "originator") : undefined) ?? "codex_cli_rs";
    const session = headerOf(client, "session_id") ?? headerOf(client, "x-session-id");
    if (session !== undefined) headers["session_id"] = session;
    return headers;
  }

  protected override buildResponsesPayload(args: ResponsesCallArgs): Record<string, unknown> {
    // The subscription backend is stateless from the proxy's point of view;
    // Model-Proxy owns response storage and previous_response_id chains.
    return { ...super.buildResponsesPayload(args), store: false };
  }
}

const DEFAULT_USER_AGENT = "codex_cli_rs/0.101.0 (model-proxy/2.0)";

/** Client headers forwarded to the ChatGPT backend; credentials never are. */
function isForwardedCodexHeader(name: string): boolean {
  if (name === "chatgpt-account-id") return false; // set from the pooled account
  return (
    name.startsWith("x-codex-") ||
    name.startsWith("x-openai-") ||
    name.startsWith("x-responsesapi-") ||
    name === "openai-beta" ||
    name === "conversation_id" ||
    name === "x-client-request-id"
  );
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (headers === undefined) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && value.length > 0 && value.length <= 256) return value;
  }
  return undefined;
}
