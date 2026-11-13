import type { OpenAICallArgs, ProviderCallContext } from "./base.ts";
import {
  GeminiStreamSignatureRecorder,
  recordGeminiSignaturesFromResponse,
} from "./gemini-thought-signatures.ts";
import { OpenAIProvider } from "./openai-provider.ts";

/**
 * Gemini exposed via its OpenAI-compatible endpoint. The base OpenAIProvider
 * already handles the Gemini-specific payload quirks by provider name
 * (including re-attaching tool-call thought signatures); this subclass
 * records the signatures Gemini returns so they can be re-attached later.
 */
export class GeminiOpenAIProvider extends OpenAIProvider {
  constructor(providerName = "gemini") {
    super(providerName);
  }

  override async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const result = await super.callOpenAI(args, ctx);
    try {
      recordGeminiSignaturesFromResponse(result);
    } catch {
      // never fail a request over signature bookkeeping
    }
    return result;
  }

  override async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const recorder = new GeminiStreamSignatureRecorder();
    for await (const chunk of super.streamOpenAI(args, ctx)) {
      try {
        recorder.observeSSE(chunk);
      } catch {
        // ignore
      }
      yield chunk;
    }
  }
}
