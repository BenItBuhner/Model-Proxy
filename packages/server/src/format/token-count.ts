/**
 * Local input-token estimate for `/v1/messages/count_tokens`.
 *
 * Claude Code calls count_tokens for context accounting. Answering locally
 * works for every route (Anthropic or translated) and never spends
 * subscription quota; the figure errs slightly high (about 3.5 characters per
 * token, a fixed cost per image) so size checks stay conservative.
 */

import { isObject } from "../shared/utils.ts";

const CHARS_PER_TOKEN = 3.5;
/** Anthropic's documented ceiling for one image (about 1.15 megapixels). */
const IMAGE_TOKENS = 1_600;
/** A PDF page is billed as text plus an image. */
const DOCUMENT_TOKENS = 2_000;

function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function blockTokens(block: unknown): number {
  if (typeof block === "string") return textTokens(block);
  if (!isObject(block)) return 0;
  switch (block["type"]) {
    case "text":
      return textTokens(String(block["text"] ?? ""));
    case "thinking":
      return textTokens(String(block["thinking"] ?? ""));
    case "redacted_thinking":
      return textTokens(String(block["data"] ?? "")) / 4;
    case "image":
      return IMAGE_TOKENS;
    case "document": {
      const source = block["source"];
      if (isObject(source) && source["type"] === "text") {
        return textTokens(String(source["data"] ?? ""));
      }
      return DOCUMENT_TOKENS;
    }
    case "tool_use":
      return (
        textTokens(String(block["name"] ?? "")) + textTokens(JSON.stringify(block["input"] ?? {}))
      );
    case "tool_result": {
      const content = block["content"];
      if (Array.isArray(content))
        return content.reduce((sum: number, b) => sum + blockTokens(b), 0);
      return textTokens(typeof content === "string" ? content : JSON.stringify(content ?? ""));
    }
    default:
      return textTokens(JSON.stringify(block));
  }
}

function contentTokens(content: unknown): number {
  if (Array.isArray(content)) return content.reduce((sum: number, b) => sum + blockTokens(b), 0);
  return blockTokens(content);
}

export function estimateAnthropicInputTokens(request: Record<string, unknown>): number {
  let total = 0;
  total += contentTokens(request["system"]);
  const messages = Array.isArray(request["messages"]) ? request["messages"] : [];
  for (const message of messages) {
    if (!isObject(message)) continue;
    total += 4 + contentTokens(message["content"]);
  }
  const tools = Array.isArray(request["tools"]) ? request["tools"] : [];
  for (const tool of tools) total += textTokens(JSON.stringify(tool));
  return Math.max(1, Math.ceil(total));
}
