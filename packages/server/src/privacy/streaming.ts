import type { PrivacyContext } from "./context.ts";
import { blockedToolNotice, processToolCalls } from "./tool-calls.ts";
import type { PrivacyProtocol } from "./types.ts";

interface TextBuffer {
  text: string;
  channel: "content" | "reasoning";
  makeEvent: (sanitized: string) => string;
  codeFenceOpen: boolean;
  firstBufferedAt: number;
}

interface OpenAiToolBuffer {
  index: number;
  choiceIndex: number;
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
  toolType?: string;
  addedEvent?: Record<string, unknown>;
  doneEvent?: Record<string, unknown>;
}

export interface PrivacyStreamOptions {
  protocol: PrivacyProtocol;
  requestTools?: unknown[];
  rehydrate?: boolean;
  recordFindings?: boolean;
  direction?: "outbound" | "storage";
}

const MAX_STREAM_BUFFER = 1_000_000;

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
  private readonly direction: "outbound" | "storage";
  private readonly outboundEnabled: boolean;
  private readonly toolCallsEnabled: boolean;
  private readonly enabled: boolean;
  private sseBuffer = "";
  private blockedEmitted = false;
  private readonly textBuffers = new Map<string, TextBuffer>();
  private readonly openAiTools = new Map<string, OpenAiToolBuffer>();
  private openAiFunctionCall: OpenAiFunctionCallBuffer | undefined;
  private openAiChunkTemplate: Record<string, unknown> | undefined;
  private readonly anthropicTools = new Map<number, AnthropicToolBuffer>();
  private readonly responsesTools = new Map<string, ResponsesToolBuffer>();
  private openAiBlockedRuleId: string | undefined;
  private openAiBlockedChoiceIndex = 0;
  private openAiBlockedNoticeEmitted = false;
  private openAiEmittedToolCalls = 0;
  private anthropicBlockedRuleId: string | undefined;
  private anthropicBlockedNoticeEmitted = false;
  private anthropicEmittedToolUse = 0;
  private responsesBlockedRuleId: string | undefined;
  private responsesBlockedNoticeEmitted = false;

  constructor(ctx: PrivacyContext, options: PrivacyStreamOptions) {
    this.ctx = ctx;
    this.protocol = options.protocol;
    this.requestTools = options.requestTools;
    this.rehydrate = options.rehydrate !== false;
    this.recordFindings = options.recordFindings !== false;
    this.direction = options.direction ?? "outbound";
    this.outboundEnabled =
      !ctx.isOff &&
      (this.direction === "storage"
        ? ctx.policy.directions.storage
        : ctx.policy.directions.outbound);
    this.toolCallsEnabled = !ctx.isOff && ctx.policy.directions.toolCalls;
    this.enabled = this.outboundEnabled || this.toolCallsEnabled;
  }

  private normalizeSseBuffer(): void {
    this.sseBuffer = this.sseBuffer.replace(/\r\n/g, "\n");
    if (!this.sseBuffer.endsWith("\r")) {
      this.sseBuffer = this.sseBuffer.replace(/\r/g, "\n");
    }
  }

  private nextBlockBoundary(): { index: number; length: number } | undefined {
    const lf = this.sseBuffer.indexOf("\n\n");
    if (lf < 0) return undefined;
    return { index: lf, length: 2 };
  }

  private blockedEvent(): string {
    const blocked = this.ctx.blocked;
    return formatSse({
      type: "error",
      error: {
        type: "privacy_policy_violation",
        message: blocked?.message ?? "Privacy Shield blocked the response",
        ...(blocked?.ruleId !== undefined ? { code: blocked.ruleId } : {}),
      },
    });
  }

  push(chunk: string): string[] {
    if (!this.enabled) return [chunk];
    if (this.ctx.isEnforce && this.ctx.blocked !== undefined) {
      if (this.blockedEmitted) return [];
      this.blockedEmitted = true;
      return [this.blockedEvent()];
    }
    this.sseBuffer += chunk;
    this.normalizeSseBuffer();
    if (this.sseBuffer.length > MAX_STREAM_BUFFER) {
      this.ctx.block(
        "Privacy Shield stream buffer limit exceeded",
        "stream.buffer_limit",
        "stream.buffer_limit",
        413,
      );
      this.sseBuffer = "";
      if (!this.blockedEmitted) {
        this.blockedEmitted = true;
        return [this.blockedEvent()];
      }
      return [];
    }
    const out: string[] = [];
    out.push(...this.flushDue());
    let boundary = this.nextBlockBoundary();
    while (boundary !== undefined) {
      const block = this.sseBuffer.slice(0, boundary.index);
      this.sseBuffer = this.sseBuffer.slice(boundary.index + boundary.length);
      this.processBlock(block, out);
      if (this.ctx.isEnforce && this.ctx.blocked !== undefined) {
        this.sseBuffer = "";
        if (!this.blockedEmitted) {
          this.blockedEmitted = true;
          out.push(this.blockedEvent());
        }
        return out;
      }
      boundary = this.nextBlockBoundary();
    }
    return out;
  }

  async finishAsync(): Promise<string[]> {
    if (!this.enabled) return [];
    if (this.ctx.isEnforce && this.ctx.blocked !== undefined) {
      if (this.blockedEmitted) return [];
      this.blockedEmitted = true;
      return [this.blockedEvent()];
    }
    if (this.ctx.policy.detectors.classifier.enabled) {
      const texts = new Set<string>();
      for (const buffer of this.textBuffers.values()) {
        if (buffer.text.length === 0) continue;
        texts.add(buffer.text);
        if (!this.ctx.policy.vault.rehydrateInCodeBlocks) {
          for (const part of buffer.text.split(/(```[\s\S]*?```)/g)) {
            if (part.length > 0) texts.add(part);
          }
        }
      }
      if (texts.size > 0) await this.ctx.prepareClassifier(texts);
    }
    return this.finish();
  }

  finish(): string[] {
    if (!this.enabled) return [];
    if (this.ctx.isEnforce && this.ctx.blocked !== undefined) {
      if (this.blockedEmitted) return [];
      this.blockedEmitted = true;
      return [this.blockedEvent()];
    }
    const out: string[] = [];
    this.flushTextBuffers(out, true);
    if (this.sseBuffer.trim().length > 0) {
      this.processBlock(this.sseBuffer, out);
      this.sseBuffer = "";
    }
    this.flushTextBuffers(out, true);
    this.flushOpenAiTools(out);
    this.flushAnthropicTools(out);
    this.flushResponsesTools(out);
    return out;
  }

  private processBlock(block: string, out: string[]): void {
    if (block.trim().length === 0) return;
    const parsed = parseSseBlock(block);
    if (parsed === undefined) {
      if (block.startsWith(":")) {
        if (!this.ctx.isEnforce) out.push(`${block}\n\n`);
        return;
      }
      out.push(`${block}\n\n`);
      return;
    }
    if (parsed.data.trim() === "[DONE]") {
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
      if (typeof obj === "string") {
        const sanitized = this.sanitizeDelta(obj, "content");
        out.push(formatSse({ data: sanitized }, parsed.eventName));
      } else {
        out.push(`${block}\n\n`);
      }
      return;
    }
    if (parsed.eventName === "error" || obj["type"] === "error") {
      const sanitized = this.ctx.sanitizeJson(obj, {
        direction: this.direction,
        rehydrate: false,
        recordFindings: this.recordFindings,
      });
      out.push(formatSse(sanitized as Record<string, unknown>, parsed.eventName));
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
    const sanitized = this.ctx.sanitizeJson(obj, {
      direction: this.direction,
      rehydrate: this.direction === "outbound" ? this.rehydrate : false,
      recordFindings: this.recordFindings,
      skipToolArgs: true,
    });
    out.push(formatSse(sanitized as Record<string, unknown>, parsed.eventName));
  }

  private sanitizeDelta(text: string, channel: "content" | "reasoning"): string {
    return this.ctx.sanitizeText(text, {
      direction: this.direction,
      channel,
      rehydrate: this.direction === "outbound" ? this.rehydrate : false,
      recordFindings: this.recordFindings,
    }).text;
  }

  private sanitizeDeltaWithCodeState(
    text: string,
    channel: "content" | "reasoning",
    buffer: TextBuffer,
  ): string {
    if (this.direction !== "outbound" || this.ctx.policy.vault.rehydrateInCodeBlocks) {
      return this.sanitizeDelta(text, channel);
    }
    const parts = text.split(/(```)/g);
    let out = "";
    for (const part of parts) {
      if (part === "```") {
        buffer.codeFenceOpen = !buffer.codeFenceOpen;
        out += part;
        continue;
      }
      if (part.length === 0) continue;
      out += this.ctx.sanitizeText(part, {
        direction: this.direction,
        channel,
        rehydrate: !buffer.codeFenceOpen,
        recordFindings: this.recordFindings,
      }).text;
    }
    return out;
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
      buffer = { text: "", channel, makeEvent, codeFenceOpen: false, firstBufferedAt: Date.now() };
      this.textBuffers.set(key, buffer);
    } else {
      buffer.makeEvent = makeEvent;
    }
    buffer.text += delta;
    if (this.ctx.policy.detectors.classifier.enabled) return;
    if (this.ctx.policy.streaming.strictBufferFullResponse) return;
    const holdback = this.ctx.streamingHoldback();
    let safeLen = buffer.text.length - holdback;
    if (safeLen <= 0) return;
    safeLen = this.ctx.vault.adjustSafePrefix(buffer.text, safeLen);
    for (const span of this.ctx.detect(buffer.text)) {
      if (span.start < safeLen && span.end > safeLen) safeLen = span.start;
    }
    const partialSecret =
      /(?:^|[^A-Za-z0-9_])((?:sk-(?:proj-|svcacct-|admin-)?|sk-ant-|AKIA|ASIA|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+|(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|redis|amqp):\/\/)[A-Za-z0-9._~+/=:@\r\n-]*)$/i.exec(
        buffer.text,
      );
    if (partialSecret !== null) {
      const start = partialSecret.index;
      if (start < safeLen) safeLen = start;
    }
    if (buffer.text.length > MAX_STREAM_BUFFER) {
      safeLen = Math.max(safeLen, buffer.text.length - holdback);
    }
    if (safeLen <= 0) return;
    const prefix = buffer.text.slice(0, safeLen);
    buffer.text = buffer.text.slice(safeLen);
    const sanitized = this.sanitizeDeltaWithCodeState(prefix, channel, buffer);
    if (sanitized.length > 0) out.push(buffer.makeEvent(sanitized));
  }

  flushDue(now = Date.now()): string[] {
    if (!this.enabled) return [];
    if (this.ctx.isEnforce && this.ctx.blocked !== undefined) return [];
    const holdbackMs = this.ctx.policy.streaming.holdbackMs;
    if (holdbackMs <= 0) return [];
    const out: string[] = [];
    for (const [key, buffer] of [...this.textBuffers.entries()]) {
      if (buffer.text.length === 0) continue;
      if (now - buffer.firstBufferedAt < holdbackMs) continue;
      if (this.ctx.policy.detectors.classifier.enabled) continue;
      this.textBuffers.delete(key);
      const sanitized = this.sanitizeDeltaWithCodeState(buffer.text, buffer.channel, buffer);
      if (sanitized.length > 0) out.push(buffer.makeEvent(sanitized));
    }
    return out;
  }

  private flushTextBuffers(out: string[], force = false): void {
    if (!this.outboundEnabled) return;
    if (this.ctx.policy.detectors.classifier.enabled && !force) return;
    for (const [key, buffer] of [...this.textBuffers.entries()]) {
      this.textBuffers.delete(key);
      if (buffer.text.length === 0) continue;
      const sanitized = this.sanitizeDeltaWithCodeState(buffer.text, buffer.channel, buffer);
      if (sanitized.length > 0) out.push(buffer.makeEvent(sanitized));
    }
  }

  private makeOpenAiTextEvent(
    obj: Record<string, unknown>,
    choiceIndex: number,
    field: string,
    sanitized: string,
  ): string {
    const chunk: Record<string, unknown> = {
      id: typeof obj["id"] === "string" ? obj["id"] : "",
      object: typeof obj["object"] === "string" ? obj["object"] : "chat.completion.chunk",
      created: typeof obj["created"] === "number" ? obj["created"] : 0,
      model: typeof obj["model"] === "string" ? obj["model"] : "",
      choices: [
        {
          index: choiceIndex,
          delta: { [field]: sanitized },
          finish_reason: null,
        },
      ],
    };
    return formatSse(chunk);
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
            (sanitized) => this.makeOpenAiTextEvent(obj, choiceIndex, "content", sanitized),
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
            (sanitized) =>
              this.makeOpenAiTextEvent(obj, choiceIndex, "reasoning_content", sanitized),
            out,
          );
        }
        if (typeof delta["reasoning"] === "string" && delta["reasoning"].length > 0) {
          handled = true;
          this.appendText(
            `openai:${choiceIndex}:reasoning`,
            delta["reasoning"],
            "reasoning",
            (sanitized) => this.makeOpenAiTextEvent(obj, choiceIndex, "reasoning", sanitized),
            out,
          );
        }
        if (typeof delta["refusal"] === "string" && delta["refusal"].length > 0) {
          handled = true;
          this.appendText(
            `openai:${choiceIndex}:refusal`,
            delta["refusal"],
            "content",
            (sanitized) => this.makeOpenAiTextEvent(obj, choiceIndex, "refusal", sanitized),
            out,
          );
        }
        if (isPlainObject(delta["audio"]) && typeof delta["audio"]["transcript"] === "string") {
          handled = true;
          const sanitized = this.sanitizeDelta(delta["audio"]["transcript"], "content");
          const clone = cloneObject(obj);
          const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
          const target =
            clonedChoices.find((c) => isPlainObject(c) && c["index"] === choiceIndex) ??
            clonedChoices[0];
          if (isPlainObject(target)) {
            const clonedDelta = isPlainObject(target["delta"]) ? target["delta"] : {};
            const clonedAudio = isPlainObject(clonedDelta["audio"]) ? clonedDelta["audio"] : {};
            clonedAudio["transcript"] = sanitized;
            clonedDelta["audio"] = clonedAudio;
            target["delta"] = clonedDelta;
            target["finish_reason"] = null;
          }
          out.push(formatSse(clone));
        }
        const toolCalls = delta["tool_calls"];
        if (Array.isArray(toolCalls)) {
          handled = true;
          for (const toolCall of toolCalls) {
            if (!isPlainObject(toolCall)) continue;
            const index = typeof toolCall["index"] === "number" ? toolCall["index"] : 0;
            const toolKey = `${choiceIndex}:${index}`;
            let buffer = this.openAiTools.get(toolKey);
            if (buffer === undefined) {
              buffer = { index, choiceIndex, name: "", args: "" };
              this.openAiTools.set(toolKey, buffer);
            }
            if (typeof toolCall["id"] === "string") buffer.id = toolCall["id"];
            if (typeof toolCall["type"] === "string") buffer.type = toolCall["type"];
            const fn = toolCall["function"];
            if (isPlainObject(fn)) {
              if (typeof fn["name"] === "string" && fn["name"].length > 0) {
                buffer.name = fn["name"];
              }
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
        const effectiveFinishReason = this.effectiveOpenAiFinishReason(finishReason);
        const clone = cloneObject(obj);
        const clonedChoices = clone["choices"] as Array<Record<string, unknown>>;
        for (const clonedChoice of clonedChoices) {
          if (isPlainObject(clonedChoice)) {
            clonedChoice["delta"] = {};
            clonedChoice["finish_reason"] = effectiveFinishReason;
          }
        }
        out.push(formatSse(clone));
      }
    }
    if (!handled) out.push(formatSse(obj));
  }

  private effectiveOpenAiFinishReason(finishReason: unknown): unknown {
    if (
      this.openAiBlockedRuleId !== undefined &&
      this.openAiEmittedToolCalls === 0 &&
      (finishReason === "tool_calls" || finishReason === "function_call")
    ) {
      return "stop";
    }
    return finishReason;
  }

  private emitOpenAiBlockedNotice(out: string[]): void {
    if (this.openAiBlockedRuleId === undefined || this.openAiBlockedNoticeEmitted) return;
    this.openAiBlockedNoticeEmitted = true;
    const template =
      this.openAiChunkTemplate ??
      ({ id: "", object: "chat.completion.chunk", created: 0, model: "", choices: [] } as Record<
        string,
        unknown
      >);
    out.push(
      this.makeOpenAiTextEvent(
        template,
        this.openAiBlockedChoiceIndex,
        "content",
        blockedToolNotice(this.openAiBlockedRuleId),
      ),
    );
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
          onBlocked: (ruleId) => {
            this.openAiBlockedRuleId ??= ruleId;
            this.openAiBlockedChoiceIndex = tool.choiceIndex;
          },
        }) as {
          choices?: Array<{
            message?: { tool_calls?: Array<{ function?: { arguments?: unknown } }> };
          }>;
        };
        const processedToolCalls = processed.choices?.[0]?.message?.tool_calls;
        if (!Array.isArray(processedToolCalls) || processedToolCalls.length === 0) {
          continue;
        }
        const sanitizedArgs = processedToolCalls[0]?.function?.arguments;
        if (typeof sanitizedArgs === "string") args = sanitizedArgs;
      }
      this.openAiEmittedToolCalls++;
      const chunk: Record<string, unknown> =
        template !== undefined
          ? cloneObject(template)
          : { id: "", object: "chat.completion.chunk", created: 0, model: "", choices: [] };
      chunk["choices"] = [
        {
          index: tool.choiceIndex,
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
    this.emitOpenAiBlockedNotice(out);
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
        onBlocked: (ruleId) => {
          this.openAiBlockedRuleId ??= ruleId;
          this.openAiBlockedChoiceIndex = 0;
        },
      }) as {
        choices?: Array<{ message?: { function_call?: { arguments?: unknown } } }>;
      };
      const processedFunctionCall = processed.choices?.[0]?.message?.function_call;
      if (processedFunctionCall === undefined) {
        this.emitOpenAiBlockedNotice(out);
        return;
      }
      const sanitizedArgs = processedFunctionCall.arguments;
      if (typeof sanitizedArgs === "string") args = sanitizedArgs;
    }
    this.openAiEmittedToolCalls++;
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
          let buffer = this.anthropicTools.get(index);
          if (buffer === undefined) {
            buffer = {
              index,
              id: "",
              name: "",
              inputJson: "",
              startEvent: {
                type: "content_block_start",
                index,
                content_block: { type: "tool_use", id: "", name: "", input: {} },
              },
            };
            this.anthropicTools.set(index, buffer);
          }
          buffer.inputJson += delta["partial_json"];
          return;
        }
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (type === "content_block_start") {
      const index = typeof obj["index"] === "number" ? obj["index"] : 0;
      const block = obj["content_block"];
      if (
        isPlainObject(block) &&
        (block["type"] === "tool_use" ||
          block["type"] === "mcp_tool_use" ||
          block["type"] === "server_tool_use")
      ) {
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
        this.flushAnthropicTool(index, out);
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
      if (type === "message_delta" && isPlainObject(obj["delta"])) {
        const clone = cloneObject(obj);
        const clonedDelta = isPlainObject(clone["delta"]) ? clone["delta"] : {};
        if (typeof clonedDelta["text"] === "string") {
          clonedDelta["text"] = this.sanitizeDelta(clonedDelta["text"], "content");
        }
        if (
          this.anthropicBlockedRuleId !== undefined &&
          this.anthropicEmittedToolUse === 0 &&
          clonedDelta["stop_reason"] === "tool_use"
        ) {
          clonedDelta["stop_reason"] = "end_turn";
        }
        clone["delta"] = clonedDelta;
        out.push(formatSse(clone, eventName));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    const sanitized = this.ctx.sanitizeJson(obj, {
      direction: this.direction,
      rehydrate: this.direction === "outbound" ? this.rehydrate : false,
      recordFindings: this.recordFindings,
      skipToolArgs: true,
    });
    out.push(formatSse(sanitized as Record<string, unknown>, eventName));
  }

  private flushAnthropicTool(index: number, out: string[]): void {
    const tool = this.anthropicTools.get(index);
    if (tool === undefined) return;
    this.anthropicTools.delete(index);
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
      let blockedRuleId: string | undefined;
      const processed = processToolCalls(this.ctx, synthetic, this.requestTools, {
        rehydrate: this.rehydrate,
        recordFindings: this.recordFindings,
        onBlocked: (ruleId) => {
          blockedRuleId ??= ruleId;
        },
      }) as {
        content?: Array<{ input?: unknown }>;
      };
      if (blockedRuleId !== undefined) {
        this.anthropicBlockedRuleId ??= blockedRuleId;
        if (!this.anthropicBlockedNoticeEmitted) {
          this.anthropicBlockedNoticeEmitted = true;
          const notice = blockedToolNotice(this.anthropicBlockedRuleId);
          out.push(
            formatSse(
              {
                type: "content_block_start",
                index: tool.index,
                content_block: { type: "text", text: "" },
              },
              "content_block_start",
            ),
          );
          out.push(
            formatSse(
              {
                type: "content_block_delta",
                index: tool.index,
                delta: { type: "text_delta", text: notice },
              },
              "content_block_delta",
            ),
          );
          out.push(
            formatSse({ type: "content_block_stop", index: tool.index }, "content_block_stop"),
          );
        }
        return;
      }
      const sanitizedInput = processed.content?.[0]?.input;
      if (typeof sanitizedInput === "string") partialJson = sanitizedInput;
      else if (sanitizedInput !== undefined) partialJson = JSON.stringify(sanitizedInput);
    }
    this.anthropicEmittedToolUse++;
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

  private flushAnthropicTools(out: string[]): void {
    if (this.anthropicTools.size === 0) return;
    for (const index of [...this.anthropicTools.keys()].sort((a, b) => a - b)) {
      this.flushAnthropicTool(index, out);
    }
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
        direction: this.direction,
        channel,
        rehydrate: this.direction === "outbound" ? this.rehydrate : false,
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
        direction: this.direction,
        rehydrate: this.direction === "outbound" ? this.rehydrate : false,
        recordFindings: this.recordFindings,
      });
      out.push(formatSse(clone, eventName));
      return;
    }
    if (type === "response.output_item.added") {
      const item = obj["item"];
      if (
        isPlainObject(item) &&
        (item["type"] === "function_call" ||
          item["type"] === "custom_tool_call" ||
          item["type"] === "mcp_call" ||
          item["type"] === "mcp_approval_request" ||
          item["type"] === "local_shell_call" ||
          item["type"] === "shell_call")
      ) {
        const custom = item["type"] === "custom_tool_call";
        const toolType = item["type"];
        const itemId =
          typeof item["id"] === "string" ? item["id"] : String(obj["output_index"] ?? "0");
        const outputIndex = typeof obj["output_index"] === "number" ? obj["output_index"] : 0;
        const rawArgs = custom
          ? item["input"]
          : toolType === "local_shell_call" || toolType === "shell_call"
            ? JSON.stringify(item["action"] ?? item["command"] ?? {})
            : item["arguments"];
        this.responsesTools.set(itemId, {
          itemId,
          outputIndex,
          name: typeof item["name"] === "string" ? item["name"] : "",
          args: typeof rawArgs === "string" ? rawArgs : "",
          toolType,
          ...(custom ? { custom: true } : {}),
          addedEvent: cloneObject(obj),
        });
        return;
      }
      if (isPlainObject(item)) {
        const clone = cloneObject(obj);
        clone["item"] = this.ctx.sanitizeJson(item, {
          direction: this.direction,
          rehydrate: this.direction === "outbound" ? this.rehydrate : false,
          recordFindings: this.recordFindings,
          skipToolArgs: true,
        });
        out.push(formatSse(clone, eventName));
        return;
      }
      out.push(formatSse(obj, eventName));
      return;
    }
    if (
      (type === "response.function_call_arguments.delta" ||
        type === "response.custom_tool_call_input.delta" ||
        type === "response.mcp_call_arguments.delta") &&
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
          ...(type === "response.mcp_call_arguments.delta" ? { toolType: "mcp_call" } : {}),
        };
        this.responsesTools.set(itemId, buffer);
      }
      buffer.args += obj["delta"];
      return;
    }
    if (
      type === "response.function_call_arguments.done" ||
      type === "response.custom_tool_call_input.done" ||
      type === "response.mcp_call_arguments.done"
    ) {
      return;
    }
    if (type === "response.output_item.done") {
      const item = obj["item"];
      if (
        isPlainObject(item) &&
        (item["type"] === "function_call" ||
          item["type"] === "custom_tool_call" ||
          item["type"] === "mcp_call" ||
          item["type"] === "mcp_approval_request" ||
          item["type"] === "local_shell_call" ||
          item["type"] === "shell_call")
      ) {
        const custom = item["type"] === "custom_tool_call";
        const toolType = item["type"];
        const itemId =
          typeof item["id"] === "string" ? item["id"] : String(obj["output_index"] ?? "0");
        const outputIndex = typeof obj["output_index"] === "number" ? obj["output_index"] : 0;
        let buffer = this.responsesTools.get(itemId);
        if (buffer === undefined) {
          buffer = {
            itemId,
            outputIndex,
            name: typeof item["name"] === "string" ? item["name"] : "",
            args: "",
            toolType,
            ...(custom ? { custom: true } : {}),
          };
          this.responsesTools.set(itemId, buffer);
        }
        buffer.doneEvent = cloneObject(obj);
        if (typeof item["name"] === "string" && buffer.name.length === 0)
          buffer.name = item["name"];
        const rawArgs = custom
          ? item["input"]
          : toolType === "local_shell_call" || toolType === "shell_call"
            ? JSON.stringify(item["action"] ?? item["command"] ?? {})
            : item["arguments"];
        if (typeof rawArgs === "string" && buffer.args.length === 0) buffer.args = rawArgs;
        this.flushResponsesTool(itemId, out);
        return;
      }
      if (isPlainObject(item)) {
        const clone = cloneObject(obj);
        clone["item"] = this.ctx.sanitizeJson(item, {
          direction: this.direction,
          rehydrate: this.direction === "outbound" ? this.rehydrate : false,
          recordFindings: this.recordFindings,
          skipToolArgs: true,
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
        const processed =
          this.direction === "storage"
            ? {
                response: this.ctx.sanitizeForStorage(response, {
                  recordFindings: this.recordFindings,
                }),
              }
            : this.ctx.sanitizeResponse(response, "responses", {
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
    const sanitized = this.ctx.sanitizeJson(obj, {
      direction: this.direction,
      rehydrate: this.direction === "outbound" ? this.rehydrate : false,
      recordFindings: this.recordFindings,
      skipToolArgs: true,
    });
    out.push(formatSse(sanitized as Record<string, unknown>, eventName));
  }

  private flushResponsesTool(itemId: string, out: string[]): void {
    const tool = this.responsesTools.get(itemId);
    if (tool === undefined) return;
    this.responsesTools.delete(itemId);
    const custom = tool.custom === true || tool.toolType === "custom_tool_call";
    const toolType = tool.toolType ?? (custom ? "custom_tool_call" : "function_call");
    let args = tool.args;
    if (this.toolCallsEnabled) {
      const syntheticItem: Record<string, unknown> = {
        type: toolType,
        name: tool.name,
      };
      if (custom) syntheticItem["input"] = tool.args;
      else if (toolType === "local_shell_call" || toolType === "shell_call") {
        syntheticItem["action"] = tool.args;
      } else syntheticItem["arguments"] = tool.args;
      const synthetic = { output: [syntheticItem] };
      let blockedRuleId: string | undefined;
      const processed = processToolCalls(this.ctx, synthetic, this.requestTools, {
        rehydrate: this.rehydrate,
        recordFindings: this.recordFindings,
        onBlocked: (ruleId) => {
          blockedRuleId ??= ruleId;
        },
      }) as {
        output?: Array<Record<string, unknown>>;
      };
      if (blockedRuleId !== undefined) {
        this.responsesBlockedRuleId ??= blockedRuleId;
        if (!this.responsesBlockedNoticeEmitted) {
          this.responsesBlockedNoticeEmitted = true;
          const notice = blockedToolNotice(this.responsesBlockedRuleId);
          const messageId = `msg_privacy_${tool.outputIndex}`;
          out.push(
            formatSse(
              {
                type: "response.output_item.added",
                output_index: tool.outputIndex,
                item: {
                  type: "message",
                  id: messageId,
                  role: "assistant",
                  status: "in_progress",
                  content: [],
                },
              },
              "response.output_item.added",
            ),
          );
          out.push(
            formatSse(
              {
                type: "response.output_text.delta",
                item_id: messageId,
                output_index: tool.outputIndex,
                content_index: 0,
                delta: notice,
              },
              "response.output_text.delta",
            ),
          );
          out.push(
            formatSse(
              {
                type: "response.output_text.done",
                item_id: messageId,
                output_index: tool.outputIndex,
                content_index: 0,
                text: notice,
              },
              "response.output_text.done",
            ),
          );
          out.push(
            formatSse(
              {
                type: "response.output_item.done",
                output_index: tool.outputIndex,
                item: {
                  type: "message",
                  id: messageId,
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: notice, annotations: [] }],
                },
              },
              "response.output_item.done",
            ),
          );
        }
        return;
      }
      const processedItem = processed.output?.[0];
      const sanitized = custom
        ? processedItem?.["input"]
        : toolType === "local_shell_call" || toolType === "shell_call"
          ? processedItem?.["action"]
          : processedItem?.["arguments"];
      if (typeof sanitized === "string") args = sanitized;
    }
    const added =
      tool.addedEvent !== undefined
        ? cloneObject(tool.addedEvent)
        : {
            type: "response.output_item.added",
            output_index: tool.outputIndex,
            item: {
              type: toolType,
              id: tool.itemId,
              call_id: tool.itemId,
              name: tool.name,
              ...(custom ? { input: "" } : { arguments: "" }),
            },
          };
    const addedItem = isPlainObject(added["item"]) ? added["item"] : {};
    if (custom) addedItem["input"] = "";
    else if (toolType === "local_shell_call" || toolType === "shell_call") {
      addedItem["action"] = {};
    } else addedItem["arguments"] = "";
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
      const deltaType =
        toolType === "mcp_call"
          ? "response.mcp_call_arguments.delta"
          : "response.function_call_arguments.delta";
      const doneType =
        toolType === "mcp_call"
          ? "response.mcp_call_arguments.done"
          : "response.function_call_arguments.done";
      out.push(
        formatSse(
          {
            type: deltaType,
            item_id: tool.itemId,
            output_index: tool.outputIndex,
            delta: args,
          },
          deltaType,
        ),
      );
      out.push(
        formatSse(
          {
            type: doneType,
            item_id: tool.itemId,
            output_index: tool.outputIndex,
            arguments: args,
          },
          doneType,
        ),
      );
    }
    const done =
      tool.doneEvent !== undefined
        ? cloneObject(tool.doneEvent)
        : {
            type: "response.output_item.done",
            output_index: tool.outputIndex,
            item: {
              type: toolType,
              id: tool.itemId,
              call_id: tool.itemId,
              name: tool.name,
              ...(custom ? { input: args } : { arguments: args }),
            },
          };
    const doneItem = isPlainObject(done["item"]) ? done["item"] : {};
    if (custom) doneItem["input"] = args;
    else if (toolType === "local_shell_call" || toolType === "shell_call") {
      try {
        doneItem["action"] = JSON.parse(args) as unknown;
      } catch {
        doneItem["action"] = args;
      }
    } else doneItem["arguments"] = args;
    done["item"] = doneItem;
    out.push(formatSse(done, "response.output_item.done"));
  }

  private flushResponsesTools(out: string[]): void {
    if (this.responsesTools.size === 0) return;
    for (const itemId of [...this.responsesTools.keys()].sort((a, b) => {
      const left = this.responsesTools.get(a)?.outputIndex ?? 0;
      const right = this.responsesTools.get(b)?.outputIndex ?? 0;
      return left - right;
    })) {
      this.flushResponsesTool(itemId, out);
    }
  }
}
