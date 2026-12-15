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
    const headers: Record<string, string> = {
      ...super.openAIRequestHeaders(ctx, accept),
      originator: "codex_cli_rs",
      "User-Agent": "codex_cli_rs/0.101.0 (model-proxy/2.0)",
    };
    // The client's own session id keeps the upstream prompt cache warm.
    const session =
      headerOf(ctx.clientHeaders, "session_id") ?? headerOf(ctx.clientHeaders, "x-session-id");
    if (session !== undefined) headers["session_id"] = session;
    return headers;
  }

  protected override buildResponsesPayload(args: ResponsesCallArgs): Record<string, unknown> {
    // The subscription backend is stateless from the proxy's point of view;
    // Model-Proxy owns response storage and previous_response_id chains.
    return { ...super.buildResponsesPayload(args), store: false };
  }
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (headers === undefined) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && value.length > 0 && value.length <= 256) return value;
  }
  return undefined;
}
