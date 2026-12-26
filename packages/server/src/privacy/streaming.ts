import type { PrivacyContext } from "./context.ts";
import { processToolCalls } from "./tool-calls.ts";
import type { PrivacyProtocol } from "./types.ts";

interface TextBuffer {
  text: string;
  channel: "content" | "reasoning";
  makeEvent: (sanitized: string) => string;
}

interface OpenAiToolBuffer {
  index: number;
  id?: string;
  type?: string;
  name: string;
  args: string;
}

interface OpenAiFunctionCallBuffer {
  name: string;
  args: string;
}

interface AnthropicToolBuffer {
  index: number;
  id: string;
  name: string;
  inputJson: string;
  startEvent: Record<string, unknown>;
  stopEvent?: Record<string, unknown>;
}

interface ResponsesToolBuffer {
  itemId: string;
  outputIndex: number;
  name: string;
  args: string;
  custom?: boolean;
  addedEvent?: Record<string, unknown>;
  doneEvent?: Record<string, unknown>;
}

export interface PrivacyStreamOptions {
  protocol: PrivacyProtocol;
  requestTools?: unknown[];
  rehydrate?: boolean;
  recordFindings?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneObject<T extends Record<string, unknown>>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function formatSse(obj: Record<string, unknown>, eventName?: string): string {
  const data = JSON.stringify(obj);
  return eventName !== undefined && eventName.length > 0
    ? `event: ${eventName}\ndata: ${data}\n\n`
    : `data: ${data}\n\n`;
}

function parseSseBlock(block: string): { eventName?: string; data: string } | undefined {
  let eventName: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.startsWith("event:")) {
      eventName = rawLine.slice(6).trim();
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return undefined;
  return { ...(eventName !== undefined ? { eventName } : {}), data: dataLines.join("\n") };
}

/**
 * Streaming sanitizer for SSE responses. Text deltas are held back by a
 * configurable window so tokens/surrogates and multi-character secrets are not
 * split across chunks. Tool-call deltas are buffered until complete and then
 * passed through the same tool-call firewall as non-streaming responses.
 */
export class PrivacyStreamProcessor {
  private readonly ctx: PrivacyContext;
  private readonly protocol: PrivacyProtocol;
  private readonly requestTools: unknown[] | undefined;
  private readonly rehydrate: boolean;
  private readonly recordFindings: boolean;
  private readonly outboundEnabled: boolean;
  private readonly toolCallsEnabled: boolean;
  private readonly enabled: boolean;
  private sseBuffer = "";
  private readonly textBuffers = new Map<string, TextBuffer>();
  private readonly openAiTools = new Map<number, OpenAiToolBuffer>();
  private openAiFunctionCall: OpenAiFunctionCallBuffer | undefined;
  private openAiChunkTemplate: Record<string, unknown> | undefined;
  private readonly anthropicTools = new Map<number, AnthropicToolBuffer>();
  private readonly responsesTools = new Map<string, ResponsesToolBuffer>();

  constructor(ctx: PrivacyContext, options: PrivacyStreamOptions) {
    this.ctx = ctx;
    this.protocol = options.protocol;
    this.requestTools = options.requestTools;
    this.rehydrate = options.rehydrate !== false;
    this.recordFindings = options.recordFindings !== false;
    this.outboundEnabled = !ctx.isOff && ctx.policy.directions.outbound;
    this.toolCallsEnabled = !ctx.isOff && ctx.policy.directions.toolCalls;
    this.enabled = this.outboundEnabled || this.toolCallsEnabled;
  }

  private nextBlockBoundary(): { index: number; length: number } | undefined {
    const lf = this.sseBuffer.indexOf("\n\n");
    const crlf = this.sseBuffer.indexOf("\r\n\r\n");
    if (lf < 0 && crlf < 0) return undefined;
    if (lf >= 0 && (crlf < 0 || lf <= crlf)) return { index: lf, length: 2 };
    return { index: crlf, length: 4 };
  }

  push(chunk: string): string[] {
    if (!this.enabled) return [chunk];
    this.sseBuffer += chunk;
    const out: string[] = [];
    let boundary = this.nextBlockBoundary();
    while (boundary !== undefined) {
      const block = this.sseBuffer.slice(0, boundary.index);
      this.sseBuffer = this.sseBuffer.slice(boundary.index + boundary.length);
      this.processBlock(block, out);
      boundary = this.nextBlockBoundary();
    }
    return out;
  }

  finish(): string[] {
    if (!this.enabled) return [];
    const out: string[] = [];
    if (this.sseBuffer.trim().length > 0) {
      this.processBlock(this.sseBuffer, out);
      this.sseBuffer = "";
    }
    this.flushTextBuffers(out);
    this.flushOpenAiTools(out);
    this.flushAnthropicTools(out);
    this.flushResponsesTools(out);
    return out;
  }

  private processBlock(block: string, out: string[]): void {
    if (block.trim().length === 0) return;
    if (block.startsWith(":")) {
      out.push(`${block}\n\n`);
      return;
    }
    const parsed = parseSseBlock(block);
    if (parsed === undefined) {
      out.push(`${block}\n\n`);
      return;
    }
    if (parsed.data === "[DONE]") {
      this.flushTextBuffers(out);
      this.flushOpenAiTools(out);
      this.flushAnthropicTools(out);
      this.flushResponsesTools(out);
      out.push("data: [DONE]\n\n");
      return;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(parsed.data) as unknown;
    } catch {
      if (this.ctx.isEnforce) {
        out.push(
          formatSse(
            {
              type: "error",
              error: {
                type: "privacy_stream_parse_error",
                message: "Privacy Shield could not parse upstream stream event",
              },
            },
            parsed.eventName,
          ),
        );
      } else {
        out.push(`${block}\n\n`);
      }
      return;
    }
    if (!isPlainObject(obj)) {
      out.push(`${block}\n\n`);
      return;
    }
    if (this.protocol === "openai" && Array.isArray(obj["choices"])) {
      this.handleOpenAiChunk(obj, out);
      return;
    }
    if (this.protocol === "anthropic" && typeof obj["type"] === "string") {
      this.handleAnthropicEvent(obj, parsed.eventName, out);
      return;
    }
    if (this.protocol === "responses" && typeof obj["type"] === "string") {
      this.handleResponsesEvent(obj, parsed.eventName, out);
      return;
    }
    out.push(formatSse(obj, parsed.eventName));
  }

  private sanitizeDelta(text: string, channel: "content" | "reasoning"): string {
    return this.ctx.sanitizeText(text, {
      direction: "outbound",
      channel,
      rehydrate: this.rehydrate,
      recordFindings: this.recordFindings,
    }).text;
  }

  private appendText(
    key: string,
    delta: string,
    channel: "content" | "reasoning",
    makeEvent: (sanitized: string) => string,
    out: string[],
  ): void {
    if (!this.outboundEnabled) {
      out.push(makeEvent(delta));
      return;
    }
    let buffer = this.textBuffers.get(key);
    if (buffer === undefined) {
      buffer = { text: "", channel, makeEvent };
      this.textBuffers.set(key, buffer);
    } else {
      buffer.makeEvent = makeEvent;
    }
    buffer.text += delta;
    const holdback = this.ctx.streamingHoldback();
    let safeLen = buffer.text.length - holdback;
    if (safeLen <= 0) return;
    safeLen = this.ctx.vault.adjustSafePrefix(buffer.text, safeLen);
    for (const span of this.ctx.detect(buffer.text)) {
      if (span.start < safeLen && span.end > safeLen) safeLen = span.start;
    }
    const partialSecret =
      /(?:^|[^A-Za-z0-9_])((?:sk-(?:proj-|svcacct-|admin-)?|sk-ant-|AKIA|ASIA|gh[pousr]_|xox[baprs]-|AIza|eyJ|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+)[A-Za-z0-9._~+\/-]*)$/i.exec(
        buffer.text,
      );
    if (partialSecret !== null) {
      const start = partialSecret.index + (partialSecret[0].length - partialSecret[1]!.length);
      if (start < safeLen) safeLen = start;
    }
    if (safeLen <= 0) return;
    const prefix = buffer.text.slice(0, safeLen);
    buffer.text = buffer.text.slice(safeLen);
    const sanitized = this.sanitizeDelta(prefix, channel);
    if (sanitized.length > 0) out.push(buffer.makeEvent(sanitized));
  }

  private flushTextBuffers(out: string[]): void {
    if (!this.outboundEnabled) return;
    for (const [key, buffer] of [...this.textBuffers.entries()]) {
      this.textBuffers.delete(key);
      if (buffer.text.length === 0) continue;
      const sanitized = this.sanitizeDelta(buffer.text, buffer.channel);
      if (sanitized.length > 0) out.push(buffer.makeEvent(sanitized));
    }
  }

  private handleOpenAiChunk(obj: Record<string, unknown>, out: string[]): void {
    this.openAiChunkTemplate = obj;
    const choices = obj["choices"];
    if (!Array.isArray(choices)) {
      out.push(formatSse(obj));
      return;
    }
    let handled = false;
    for (const choice of choices) {
      if (!isPlainObject(choice)) continue;
      const choiceIndex = typeof choice["index"] === "number" ? choice["index"] : 0;
      const delta = choice["delta"];
      const finishReason = choice["finish_reason"];
      if (isPlainObject(delta)) {
        if (typeof delta["content"] === "string" && delta["content"].length > 0) {
          handled = true;
          this.appendText(
            `openai:${choiceIndex}:content`,
            delta["content"],
            "content",
            (sanitized) => {
              const clone = cloneObject(obj);
              const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
              const target =
                clonedChoices.find((c) => isPlainObject(c) && c["index"] === choiceIndex) ??
                clonedChoices[0];
              if (isPlainObject(target)) {
                const clonedDelta = isPlainObject(target["delta"]) ? target["delta"] : {};
                clonedDelta["content"] = sanitized;
                target["delta"] = clonedDelta;
                target["finish_reason"] = null;
              }
              return formatSse(clone);
            },
            out,
          );
        }
        if (
          typeof delta["reasoning_content"] === "string" &&
          delta["reasoning_content"].length > 0
        ) {
          handled = true;
          this.appendText(
            `openai:${choiceIndex}:reasoning_content`,
            delta["reasoning_content"],
            "reasoning",
            (sanitized) => {
              const clone = cloneObject(obj);
              const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
              const target =
                clonedChoices.find((c) => isPlainObject(c) && c["index"] === choiceIndex) ??
                clonedChoices[0];
              if (isPlainObject(target)) {
                const clonedDelta = isPlainObject(target["delta"]) ? target["delta"] : {};
                clonedDelta["reasoning_content"] = sanitized;
                target["delta"] = clonedDelta;
                target["finish_reason"] = null;
              }
              return formatSse(clone);
            },
            out,
          );
        }
        if (typeof delta["reasoning"] === "string" && delta["reasoning"].length > 0) {
          handled = true;
          this.appendText(
            `openai:${choiceIndex}:reasoning`,
            delta["reasoning"],
            "reasoning",
            (sanitized) => {
              const clone = cloneObject(obj);
              const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
              const target =
                clonedChoices.find((c) => isPlainObject(c) && c["index"] === choiceIndex) ??
                clonedChoices[0];
              if (isPlainObject(target)) {
                const clonedDelta = isPlainObject(target["delta"]) ? target["delta"] : {};
                clonedDelta["reasoning"] = sanitized;
                target["delta"] = clonedDelta;
                target["finish_reason"] = null;
              }
              return formatSse(clone);
            },
            out,
          );
        }
        if (typeof delta["refusal"] === "string" && delta["refusal"].length > 0) {
          handled = true;
          this.appendText(
            `openai:${choiceIndex}:refusal`,
            delta["refusal"],
            "content",
            (sanitized) => {
              const clone = cloneObject(obj);
              const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
              const target =
                clonedChoices.find((c) => isPlainObject(c) && c["index"] === choiceIndex) ??
                clonedChoices[0];
              if (isPlainObject(target)) {
                const clonedDelta = isPlainObject(target["delta"]) ? target["delta"] : {};
                clonedDelta["refusal"] = sanitized;
                target["delta"] = clonedDelta;
                target["finish_reason"] = null;
              }
              return formatSse(clone);
            },
            out,
          );
        }
        const toolCalls = delta["tool_calls"];
        if (Array.isArray(toolCalls)) {
          handled = true;
          for (const toolCall of toolCalls) {
            if (!isPlainObject(toolCall)) continue;
            const index = typeof toolCall["index"] === "number" ? toolCall["index"] : 0;
            let buffer = this.openAiTools.get(index);
            if (buffer === undefined) {
              buffer = { index, name: "", args: "" };
              this.openAiTools.set(index, buffer);
            }
            if (typeof toolCall["id"] === "string") buffer.id = toolCall["id"];
            if (typeof toolCall["type"] === "string") buffer.type = toolCall["type"];
            const fn = toolCall["function"];
            if (isPlainObject(fn)) {
              if (typeof fn["name"] === "string") buffer.name = fn["name"];
              if (typeof fn["arguments"] === "string") buffer.args += fn["arguments"];
            }
          }
        }
        const functionCall = delta["function_call"];
        if (isPlainObject(functionCall)) {
          handled = true;
          if (this.openAiFunctionCall === undefined)
            this.openAiFunctionCall = { name: "", args: "" };
          if (typeof functionCall["name"] === "string")
            this.openAiFunctionCall.name = functionCall["name"];
          if (typeof functionCall["arguments"] === "string")
            this.openAiFunctionCall.args += functionCall["arguments"];
        }
      }
      if (finishReason !== null && finishReason !== undefined) {
        handled = true;
        this.flushTextBuffers(out);
        this.flushOpenAiTools(out);
        this.flushOpenAiFunctionCall(out);
        const clone = cloneObject(obj);
        const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
        for (const clonedChoice of clonedChoices) {
          if (isPlainObject(clonedChoice)) {
            clonedChoice["delta"] = {};
            clonedChoice["finish_reason"] = finishReason;
          }
        }
        out.push(formatSse(clone));
      }
    }
    if (!handled) out.push(formatSse(obj));
  }

  private flushOpenAiTools(out: string[]): void {
    if (this.openAiTools.size === 0) return;
    const template = this.openAiChunkTemplate;
    for (const tool of [...this.openAiTools.values()].sort((a, b) => a.index - b.index)) {
      let args = tool.args;
      if (this.toolCallsEnabled) {
        const synthetic = {
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: { name: tool.name, arguments: tool.args },
                  },
                ],
              },
            },
          ],
        };
        const processed = processToolCalls(this.ctx, synthetic, this.requestTools, {
          rehydrate: this.rehydrate,
          recordFindings: this.recordFindings,
        }) as {
          choices?: Array<{
            message?: { tool_calls?: Array<{ function?: { arguments?: unknown } }> };
          }>;
        };
        const sanitizedArgs = processed.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments;
        if (typeof sanitizedArgs === "string") args = sanitizedArgs;
      }
      const chunk: Record<string, unknown> =
        template !== undefined
          ? cloneObject(template)
          : { id: "", object: "chat.completion.chunk", created: 0, model: "", choices: [] };
      chunk["choices"] = [
        {
          index: tool.index,
          delta: {
            tool_calls: [
              {
                index: tool.index,
                ...(tool.id !== undefined ? { id: tool.id } : {}),
                type: tool.type ?? "function",
                function: { name: tool.name, arguments: args },
              },
            ],
          },
          finish_reason: null,
        },
      ];
      out.push(formatSse(chunk));
    }
    this.openAiTools.clear();
  }

  private flushOpenAiFunctionCall(out: string[]): void {
    if (this.openAiFunctionCall === undefined) return;
    const buffer = this.openAiFunctionCall;
    this.openAiFunctionCall = undefined;
    let args = buffer.args;
    if (this.toolCallsEnabled) {
      const synthetic = {
        choices: [
          {
            message: {
              function_call: { name: buffer.name, arguments: buffer.args },
            },
          },
        ],
      };
      const processed = processToolCalls(this.ctx, synthetic, this.requestTools, {
        rehydrate: this.rehydrate,
        recordFindings: this.recordFindings,
      }) as {
        choices?: Array<{ message?: { function_call?: { arguments?: unknown } } }>;
      };
      const sanitizedArgs = processed.choices?.[0]?.message?.function_call?.arguments;
      if (typeof sanitizedArgs === "string") args = sanitizedArgs;
    }
    const chunk: Record<string, unknown> =
      this.openAiChunkTemplate !== undefined
        ? cloneObject(this.openAiChunkTemplate)
        : { id: "", object: "chat.completion.chunk", created: 0, model: "", choices: [] };
    chunk["choices"] = [
      {
        index: 0,
        delta: { function_call: { name: buffer.name, arguments: args } },
        finish_reason: null,
      },
    ];
    out.push(formatSse(chunk));
  }

  private handleAnthropicEvent(
    obj: Record<string, unknown>,
    eventName: string | undefined,
    out: string[],
  ): void {
    const type = obj["type"];
    if (type === "content_block_delta") {
      const index = typeof obj["index"] === "number" ? obj["index"] : 0;
      const delta = obj["delta"];
      if (isPlainObject(delta)) {
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          this.appendText(
            `anthropic:${index}:text`,
            delta["text"],
            "content",
            (sanitized) => {
              const clone = cloneObject(obj);
              const clonedDelta = isPlainObject(clone["delta"]) ? clone["delta"] : {};
              clonedDelta["text"] = sanitized;
              clone["delta"] = clonedDelta;
              return formatSse(clone, eventName ?? "content_block_delta");
            },
            out,
          );
          return;
        }
        if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
          this.appendText(
            `anthropic:${index}:thinking`,
            delta["thinking"],
            "reasoning",
            (sanitized) => {
              const clone = cloneObject(obj);
              const clonedDelta = isPlainObject(clone["delta"]) ? clone["delta"] : {};
              clonedDelta["thinking"] = sanitized;
              clone["delta"] = clonedDelta;
              return formatSse(clone, eventName ?? "content_block_delta");
            },
            out,
          );
          return;
        }
        if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
          const buffer = this.anthropicTools.get(index);
          if (buffer !== undefined) {
            buffer.inputJson += delta["partial_json"];
            return;
          }
        }
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (type === "content_block_start") {
      const index = typeof obj["index"] === "number" ? obj["index"] : 0;
      const block = obj["content_block"];
      if (isPlainObject(block) && block["type"] === "tool_use") {
        this.anthropicTools.set(index, {
          index,
          id: typeof block["id"] === "string" ? block["id"] : "",
          name: typeof block["name"] === "string" ? block["name"] : "",
          inputJson: "",
          startEvent: cloneObject(obj),
        });
        return;
      }
      if (
        isPlainObject(block) &&
        (typeof block["text"] === "string" || typeof block["thinking"] === "string")
      ) {
        const clone = cloneObject(obj);
        const clonedBlock = isPlainObject(clone["content_block"]) ? clone["content_block"] : {};
        if (typeof clonedBlock["text"] === "string" && clonedBlock["text"].length > 0) {
          clonedBlock["text"] = this.sanitizeDelta(clonedBlock["text"], "content");
        }
        if (typeof clonedBlock["thinking"] === "string" && clonedBlock["thinking"].length > 0) {
          clonedBlock["thinking"] = this.sanitizeDelta(clonedBlock["thinking"], "reasoning");
        }
        clone["content_block"] = clonedBlock;
        out.push(formatSse(clone, eventName));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (type === "content_block_stop") {
      const index = typeof obj["index"] === "number" ? obj["index"] : 0;
      const buffer = this.anthropicTools.get(index);
      if (buffer !== undefined) {
        buffer.stopEvent = cloneObject(obj);
        this.flushAnthropicTools(out);
        return;
      }
      this.flushTextBuffers(out);
      out.push(formatSse(obj, eventName));
      return;
    }
    if (type === "message_start") {
      const message = obj["message"];
      if (
        isPlainObject(message) &&
        Array.isArray(message["content"]) &&
        message["content"].length > 0
      ) {
        const processed = this.ctx.sanitizeResponse({ content: message["content"] }, "anthropic", {
          ...(this.requestTools !== undefined ? { requestTools: this.requestTools } : {}),
          rehydrate: this.rehydrate,
          recordFindings: this.recordFindings,
        });
        const clone = cloneObject(obj);
        const clonedMessage = isPlainObject(clone["message"]) ? clone["message"] : {};
        clonedMessage["content"] = (processed.response as Record<string, unknown>)["content"];
        clone["message"] = clonedMessage;
        out.push(formatSse(clone, eventName));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (type === "message_delta" || type === "message_stop") {
      this.flushTextBuffers(out);
      this.flushAnthropicTools(out);
      if (
        type === "message_delta" &&
        isPlainObject(obj["delta"]) &&
        typeof obj["delta"]["text"] === "string"
      ) {
        const clone = cloneObject(obj);
        const clonedDelta = isPlainObject(clone["delta"]) ? clone["delta"] : {};
        clonedDelta["text"] = this.sanitizeDelta(clonedDelta["text"] as string, "content");
        clone["delta"] = clonedDelta;
        out.push(formatSse(clone, eventName));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    out.push(formatSse(obj, eventName));
  }

  private flushAnthropicTools(out: string[]): void {
    if (this.anthropicTools.size === 0) return;
    for (const tool of [...this.anthropicTools.values()].sort((a, b) => a.index - b.index)) {
      let partialJson = tool.inputJson.length > 0 ? tool.inputJson : "{}";
      if (this.toolCallsEnabled) {
        const synthetic = {
          content: [
            {
              type: "tool_use",
              name: tool.name,
              input: tool.inputJson.length > 0 ? tool.inputJson : "{}",
            },
          ],
        };
        const processed = processToolCalls(this.ctx, synthetic, this.requestTools, {
          rehydrate: this.rehydrate,
          recordFindings: this.recordFindings,
        }) as {
          content?: Array<{ input?: unknown }>;
        };
        const sanitizedInput = processed.content?.[0]?.input;
        if (typeof sanitizedInput === "string") partialJson = sanitizedInput;
        else if (sanitizedInput !== undefined) partialJson = JSON.stringify(sanitizedInput);
      }
      const start = cloneObject(tool.startEvent);
      const startBlock = isPlainObject(start["content_block"]) ? start["content_block"] : {};
      startBlock["input"] = {};
      start["content_block"] = startBlock;
      out.push(formatSse(start, "content_block_start"));
      out.push(
        formatSse(
          {
            type: "content_block_delta",
            index: tool.index,
            delta: { type: "input_json_delta", partial_json: partialJson },
          },
          "content_block_delta",
        ),
      );
      const stop =
        tool.stopEvent !== undefined
          ? cloneObject(tool.stopEvent)
          : { type: "content_block_stop", index: tool.index };
      out.push(formatSse(stop, "content_block_stop"));
    }
    this.anthropicTools.clear();
  }

  private handleResponsesEvent(
    obj: Record<string, unknown>,
    eventName: string | undefined,
    out: string[],
  ): void {
    const type = obj["type"];
    if (type === "response.output_text.delta" && typeof obj["delta"] === "string") {
      const key = `responses:${String(obj["item_id"] ?? "")}:${String(obj["output_index"] ?? "")}:${String(obj["content_index"] ?? "")}:text`;
      this.appendText(
        key,
        obj["delta"],
        "content",
        (sanitized) => {
          const clone = cloneObject(obj);
          clone["delta"] = sanitized;
          return formatSse(clone, eventName ?? "response.output_text.delta");
        },
        out,
      );
      return;
    }
    if (
      (type === "response.reasoning_summary_text.delta" ||
        type === "response.reasoning_text.delta") &&
      typeof obj["delta"] === "string"
    ) {
      const key = `responses:${String(obj["item_id"] ?? "")}:${String(obj["output_index"] ?? "")}:${String(obj["content_index"] ?? "")}:reasoning`;
      this.appendText(
        key,
        obj["delta"],
        "reasoning",
        (sanitized) => {
          const clone = cloneObject(obj);
          clone["delta"] = sanitized;
          return formatSse(clone, eventName ?? String(type));
        },
        out,
      );
      return;
    }
    if (
      (type === "response.output_text.done" ||
        type === "response.reasoning_summary_text.done" ||
        type === "response.reasoning_text.done") &&
      typeof obj["text"] === "string"
    ) {
      this.flushTextBuffers(out);
      const channel = type === "response.output_text.done" ? "content" : "reasoning";
      const sanitized = this.ctx.sanitizeText(obj["text"], {
        direction: "outbound",
        channel,
        rehydrate: this.rehydrate,
        recordFindings: this.recordFindings,
      }).text;
      const clone = cloneObject(obj);
      clone["text"] = sanitized;
      out.push(formatSse(clone, eventName ?? String(type)));
      return;
    }
    if (
      (type === "response.content_part.added" ||
        type === "response.content_part.done" ||
        type === "response.reasoning_summary_part.added" ||
        type === "response.reasoning_summary_part.done") &&
      isPlainObject(obj["part"])
    ) {
      const clone = cloneObject(obj);
      clone["part"] = this.ctx.sanitizeJson(obj["part"], {
        direction: "outbound",
        rehydrate: this.rehydrate,
        recordFindings: this.recordFindings,
      });
      out.push(formatSse(clone, eventName));
      return;
    }
    if (type === "response.output_item.added") {
      const item = obj["item"];
      if (
        isPlainObject(item) &&
        (item["type"] === "function_call" || item["type"] === "custom_tool_call")
      ) {
        const custom = item["type"] === "custom_tool_call";
        const itemId =
          typeof item["id"] === "string" ? item["id"] : String(obj["output_index"] ?? "0");
        const outputIndex = typeof obj["output_index"] === "number" ? obj["output_index"] : 0;
        this.responsesTools.set(itemId, {
          itemId,
          outputIndex,
          name: typeof item["name"] === "string" ? item["name"] : "",
          args:
            typeof (custom ? item["input"] : item["arguments"]) === "string"
              ? ((custom ? item["input"] : item["arguments"]) as string)
              : "",
          ...(custom ? { custom: true } : {}),
          addedEvent: cloneObject(obj),
        });
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (
      (type === "response.function_call_arguments.delta" ||
        type === "response.custom_tool_call_input.delta") &&
      typeof obj["delta"] === "string"
    ) {
      const itemId =
        typeof obj["item_id"] === "string" ? obj["item_id"] : String(obj["output_index"] ?? "0");
      let buffer = this.responsesTools.get(itemId);
      if (buffer === undefined) {
        buffer = {
          itemId,
          outputIndex: typeof obj["output_index"] === "number" ? obj["output_index"] : 0,
          name: "",
          args: "",
          ...(type === "response.custom_tool_call_input.delta" ? { custom: true } : {}),
        };
        this.responsesTools.set(itemId, buffer);
      }
      buffer.args += obj["delta"];
      return;
    }
    if (
      type === "response.function_call_arguments.done" ||
      type === "response.custom_tool_call_input.done"
    ) {
      return;
    }
    if (type === "response.output_item.done") {
      const item = obj["item"];
      if (
        isPlainObject(item) &&
        (item["type"] === "function_call" || item["type"] === "custom_tool_call")
      ) {
        const custom = item["type"] === "custom_tool_call";
        const itemId =
          typeof item["id"] === "string" ? item["id"] : String(obj["output_index"] ?? "0");
        const buffer = this.responsesTools.get(itemId);
        if (buffer !== undefined) {
          buffer.doneEvent = cloneObject(obj);
          if (typeof item["name"] === "string" && buffer.name.length === 0)
            buffer.name = item["name"];
          const rawArgs = custom ? item["input"] : item["arguments"];
          if (typeof rawArgs === "string" && buffer.args.length === 0) buffer.args = rawArgs;
          this.flushResponsesTools(out);
          return;
        }
      }
      if (isPlainObject(item)) {
        const clone = cloneObject(obj);
        clone["item"] = this.ctx.sanitizeJson(item, {
          direction: "outbound",
          rehydrate: this.rehydrate,
          recordFindings: this.recordFindings,
        });
        out.push(formatSse(clone, eventName));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (
      type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed"
    ) {
      this.flushTextBuffers(out);
      this.flushResponsesTools(out);
      const response = obj["response"];
      if (isPlainObject(response)) {
        const processed = this.ctx.sanitizeResponse(response, "responses", {
          ...(this.requestTools !== undefined ? { requestTools: this.requestTools } : {}),
          rehydrate: this.rehydrate,
          recordFindings: this.recordFindings,
        });
        const clone = cloneObject(obj);
        clone["response"] = processed.response;
        out.push(formatSse(clone, eventName ?? String(type)));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    out.push(formatSse(obj, eventName));
  }

  private flushResponsesTools(out: string[]): void {
    if (this.responsesTools.size === 0) return;
    for (const tool of [...this.responsesTools.values()].sort(
      (a, b) => a.outputIndex - b.outputIndex,
    )) {
      let args = tool.args;
      if (this.toolCallsEnabled) {
        const synthetic = {
          output: [
            {
              type: tool.custom === true ? "custom_tool_call" : "function_call",
              name: tool.name,
              ...(tool.custom === true ? { input: tool.args } : { arguments: tool.args }),
            },
          ],
        };
        const processed = processToolCalls(this.ctx, synthetic, this.requestTools, {
          rehydrate: this.rehydrate,
          recordFindings: this.recordFindings,
        }) as {
          output?: Array<{ arguments?: unknown; input?: unknown }>;
        };
        const sanitized =
          tool.custom === true ? processed.output?.[0]?.input : processed.output?.[0]?.arguments;
        if (typeof sanitized === "string") args = sanitized;
      }
      const custom = tool.custom === true;
      const added =
        tool.addedEvent !== undefined
          ? cloneObject(tool.addedEvent)
          : {
              type: "response.output_item.added",
              output_index: tool.outputIndex,
              item: custom
                ? {
                    type: "custom_tool_call",
                    id: tool.itemId,
                    call_id: tool.itemId,
                    name: tool.name,
                    input: "",
                  }
                : {
                    type: "function_call",
                    id: tool.itemId,
                    call_id: tool.itemId,
                    name: tool.name,
                    arguments: "",
                  },
            };
      const addedItem = isPlainObject(added["item"]) ? added["item"] : {};
      if (custom) addedItem["input"] = "";
      else addedItem["arguments"] = "";
      added["item"] = addedItem;
      out.push(formatSse(added, "response.output_item.added"));
      if (custom) {
        out.push(
          formatSse(
            {
              type: "response.custom_tool_call_input.delta",
              item_id: tool.itemId,
              output_index: tool.outputIndex,
              delta: args,
            },
            "response.custom_tool_call_input.delta",
          ),
        );
        out.push(
          formatSse(
            {
              type: "response.custom_tool_call_input.done",
              item_id: tool.itemId,
              output_index: tool.outputIndex,
              input: args,
            },
            "response.custom_tool_call_input.done",
          ),
        );
      } else {
        out.push(
          formatSse(
            {
              type: "response.function_call_arguments.delta",
              item_id: tool.itemId,
              output_index: tool.outputIndex,
              delta: args,
            },
            "response.function_call_arguments.delta",
          ),
        );
        out.push(
          formatSse(
            {
              type: "response.function_call_arguments.done",
              item_id: tool.itemId,
              output_index: tool.outputIndex,
              arguments: args,
            },
            "response.function_call_arguments.done",
          ),
        );
      }
      const done =
        tool.doneEvent !== undefined
          ? cloneObject(tool.doneEvent)
          : {
              type: "response.output_item.done",
              output_index: tool.outputIndex,
              item: custom
                ? {
                    type: "custom_tool_call",
                    id: tool.itemId,
                    call_id: tool.itemId,
                    name: tool.name,
                    input: args,
                  }
                : {
                    type: "function_call",
                    id: tool.itemId,
                    call_id: tool.itemId,
                    name: tool.name,
                    arguments: args,
                  },
            };
      const doneItem = isPlainObject(done["item"]) ? done["item"] : {};
      if (custom) doneItem["input"] = args;
      else doneItem["arguments"] = args;
      done["item"] = doneItem;
      out.push(formatSse(done, "response.output_item.done"));
    }
    this.responsesTools.clear();
  }
}
