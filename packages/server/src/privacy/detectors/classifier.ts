import type { PrivacySpan } from "../types.ts";

export interface ClassifierSpan {
  start: number;
  end: number;
  kind: string;
  confidence: number;
  label: string;
}

export interface ClassifierBackend {
  readonly id: string;
  classify(
    texts: string[],
    options: { threshold?: number; signal?: AbortSignal },
  ): Promise<ClassifierSpan[][]>;
  health(): Promise<{ ok: boolean; model: string; detail?: string }>;
}

export class NoopClassifierBackend implements ClassifierBackend {
  readonly id = "noop";

  async classify(texts: string[]): Promise<ClassifierSpan[][]> {
    return texts.map(() => []);
  }

  async health(): Promise<{ ok: boolean; model: string }> {
    return { ok: true, model: "noop" };
  }
}

const LABEL_MAP: Record<string, string> = {
  private_person: "pii.person",
  private_email: "pii.email",
  private_phone: "pii.phone",
  private_address: "pii.address",
  private_url: "net.url",
  private_date: "pii.date",
  account_number: "fin.account",
  secret: "secret.credential",
  PERSON: "pii.person",
  GIVENNAME: "pii.person",
  SURNAME: "pii.person",
  EMAIL: "pii.email",
  TELEPHONENUM: "pii.phone",
  PHONE: "pii.phone",
  STREET: "pii.address",
  CITY: "pii.address",
  ZIPCODE: "pii.address",
  BUILDINGNUM: "pii.address",
  USERNAME: "pii.username",
  PASSWORD: "secret.credential",
  SECRET: "secret.credential",
  CREDITCARDNUMBER: "fin.card",
  ACCOUNTNUM: "fin.account",
  SOCIALNUM: "pii.government_id",
  IDCARDNUM: "pii.government_id",
  DRIVERLICENSENUM: "pii.government_id",
  TAXNUM: "pii.government_id",
  DATEOFBIRTH: "pii.date",
  IP: "net.ip",
  IPV4: "net.ip",
  IPV6: "net.ip",
  MAC: "net.mac",
};

export function canonicalClassifierKind(label: string): string {
  return LABEL_MAP[label] ?? LABEL_MAP[label.toUpperCase()] ?? "custom";
}

interface TransformersPipelineOutput {
  entity_group?: string;
  entity?: string;
  score?: number;
  start?: number;
  end?: number;
  word?: string;
}

interface TransformersModule {
  pipeline: (
    task: string,
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<
    (input: string, options?: Record<string, unknown>) => Promise<TransformersPipelineOutput[]>
  >;
}

/**
 * Optional local classifier backend. The dependency is loaded dynamically so
 * the deterministic core works without installing Transformers.js or any
 * model weights. Model packs are installed explicitly; no network calls are
 * made at request time.
 */
export class TransformersClassifierBackend implements ClassifierBackend {
  readonly id: string;
  private readonly model: string;
  private readonly dtype: string;
  private classifierPromise:
    | Promise<
        (input: string, options?: Record<string, unknown>) => Promise<TransformersPipelineOutput[]>
      >
    | undefined;

  constructor(model: string, options: { id?: string; dtype?: string } = {}) {
    this.model = model;
    this.id = options.id ?? `transformers:${model}`;
    this.dtype = options.dtype ?? "q8";
  }

  private async load(): Promise<
    (input: string, options?: Record<string, unknown>) => Promise<TransformersPipelineOutput[]>
  > {
    if (this.classifierPromise === undefined) {
      this.classifierPromise = (async () => {
        const moduleName = "@huggingface/transformers";
        const mod = (await import(moduleName)) as unknown as TransformersModule;
        return await mod.pipeline("token-classification", this.model, { dtype: this.dtype });
      })();
    }
    return await this.classifierPromise;
  }

  async classify(
    texts: string[],
    options: { threshold?: number; signal?: AbortSignal } = {},
  ): Promise<ClassifierSpan[][]> {
    const classifier = await this.load();
    const threshold = options.threshold ?? 0.55;
    const out: ClassifierSpan[][] = [];
    for (const text of texts) {
      if (options.signal?.aborted === true) throw new Error("classifier aborted");
      const raw = await classifier(text, { aggregation_strategy: "simple" });
      const spans: ClassifierSpan[] = [];
      for (const item of raw) {
        const label = item.entity_group ?? item.entity ?? "";
        const score = typeof item.score === "number" ? item.score : 0;
        if (score < threshold || label.length === 0) continue;
        let start = typeof item.start === "number" ? item.start : undefined;
        let end = typeof item.end === "number" ? item.end : undefined;
        if ((start === undefined || end === undefined) && typeof item.word === "string") {
          const index = text.indexOf(item.word.trim());
          if (index >= 0) {
            start = index;
            end = index + item.word.trim().length;
          }
        }
        if (start === undefined || end === undefined || end <= start) continue;
        spans.push({
          start,
          end,
          kind: canonicalClassifierKind(label),
          confidence: score,
          label,
        });
      }
      out.push(spans);
    }
    return out;
  }

  async health(): Promise<{ ok: boolean; model: string; detail?: string }> {
    try {
      await this.load();
      return { ok: true, model: this.model };
    } catch (err) {
      return {
        ok: false,
        model: this.model,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class ClassifierService {
  private backend: ClassifierBackend;
  private readonly timeoutMs: number;

  constructor(backend: ClassifierBackend = new NoopClassifierBackend(), timeoutMs = 250) {
    this.backend = backend;
    this.timeoutMs = timeoutMs;
  }

  setBackend(backend: ClassifierBackend): void {
    this.backend = backend;
  }

  get backendId(): string {
    return this.backend.id;
  }

  async classify(
    texts: string[],
    options: { threshold?: number; timeoutMs?: number } = {},
  ): Promise<{ spans: ClassifierSpan[][]; timedOut: boolean; error?: string }> {
    if (texts.length === 0) return { spans: [], timedOut: false };
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.backend.classify(texts, {
          ...(options.threshold !== undefined ? { threshold: options.threshold } : {}),
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("classifier timeout"));
          }, timeoutMs);
        }),
      ]);
      return { spans: result, timedOut: false };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { spans: texts.map(() => []), timedOut: message.includes("timeout"), error: message };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async health(): Promise<{ ok: boolean; model: string; detail?: string }> {
    return await this.backend.health();
  }
}

export function classifierSpansToPrivacySpans(spans: ClassifierSpan[]): PrivacySpan[] {
  return spans.map((span) => ({
    start: span.start,
    end: span.end,
    kind: span.kind,
    ruleId: `classifier:${span.label}`,
    source: "classifier" as const,
    confidence: span.confidence,
    priority: 50,
  }));
}
