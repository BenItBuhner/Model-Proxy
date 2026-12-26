export { mergeAbortSignals as mergeSignals } from "../shared/utils.ts";
import type { RateLimitHeaders } from "../providers/rate-limit-reset.ts";
import type {
  AudioCapabilities,
  ResolvedAudioRoute,
} from "@model-proxy/contracts/schemas/audio-routing.ts";
import type {
  AudioResponseFormat,
  AudioTranscriptionRequest,
} from "@model-proxy/contracts/schemas/audio-wire.ts";

export interface AudioProviderCallContext {
  route: ResolvedAudioRoute;
  request: AudioTranscriptionRequest;
  formData: FormData;
  file: File | Blob | undefined;
  signal: AbortSignal | undefined;
  /**
   * Per-request memoized audio payload. The fallback router reads the upload
   * once and every route/key attempt reuses the same bytes / base64 string,
   * instead of re-reading and re-encoding the file on each attempt.
   */
  audio?: AudioPayloadCache;
}

export interface AudioPayloadCache {
  bytes(file: Blob): Promise<Uint8Array>;
  base64(file: Blob): Promise<string>;
}

/** Create a cache that reads a Blob at most once and base64-encodes it at most once. */
export function createAudioPayloadCache(): AudioPayloadCache {
  let source: Blob | undefined;
  let bytesPromise: Promise<Uint8Array> | undefined;
  let base64Promise: Promise<string> | undefined;
  const bytes = (file: Blob): Promise<Uint8Array> => {
    if (bytesPromise === undefined || source !== file) {
      source = file;
      base64Promise = undefined;
      bytesPromise = file.arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    return bytesPromise;
  };
  return {
    bytes,
    base64(file: Blob): Promise<string> {
      if (base64Promise === undefined || source !== file) {
        base64Promise = bytes(file).then((b) =>
          Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64"),
        );
      }
      return base64Promise;
    },
  };
}

export interface AudioProviderResponse {
  body: ConstructorParameters<typeof Response>[0];
  status: number;
  headers: Headers;
  streaming: boolean;
}

export interface AudioProviderAdapter {
  readonly format: ResolvedAudioRoute["format"];
  transcribe(ctx: AudioProviderCallContext): Promise<AudioProviderResponse>;
}

export class AudioProviderCapabilityError extends Error {
  readonly statusCode = 422;

  constructor(message: string) {
    super(message);
    this.name = "AudioProviderCapabilityError";
  }
}

export class AudioProviderUpstreamError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly retryable: boolean,
    readonly body: string,
    /** retry-after / x-ratelimit-reset-* from the failed response, when known. */
    readonly rateLimitHeaders?: RateLimitHeaders,
  ) {
    super(message);
    this.name = "AudioProviderUpstreamError";
  }
}

export function requireAudioCapabilities(
  capabilities: AudioCapabilities,
  request: AudioTranscriptionRequest,
): void {
  const format = request.response_format ?? "json";
  if (request.stream && capabilities.streaming === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support streaming transcription.",
    );
  }
  if (format === "text" && capabilities.text === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support text transcription responses.",
    );
  }
  if (format === "verbose_json" && capabilities.verbose_json === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support verbose_json transcription responses.",
    );
  }
  if (format === "srt" && capabilities.srt === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support SRT transcription responses.",
    );
  }
  if (format === "vtt" && capabilities.vtt === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support VTT transcription responses.",
    );
  }
  if (request.timestamp_granularities.length > 0 && capabilities.timestamps === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support timestamp granularities.",
    );
  }
  if (request.url !== undefined && capabilities.url_input === false) {
    throw new AudioProviderCapabilityError(
      "Selected audio route does not support URL audio input.",
    );
  }
}

export function audioContentType(format: AudioResponseFormat): string {
  if (format === "text") return "text/plain; charset=utf-8";
  if (format === "srt") return "application/x-subrip; charset=utf-8";
  if (format === "vtt") return "text/vtt; charset=utf-8";
  return "application/json; charset=utf-8";
}
