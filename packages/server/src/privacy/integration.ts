import type { Context } from "hono";

import type { ModelRoutingConfig } from "@model-proxy/contracts/schemas/routing.ts";
import { openCredentialWithAad, sealCredentialWithAad } from "../accounts/secret-box.ts";
import { formatAnthropicError } from "../server/error-formatters.ts";
import { formatOpenAIError } from "../server/error-formatters.ts";
import { privacyConfigLoader } from "./config.ts";
import { PrivacyContext } from "./context.ts";
import {
  ClassifierService,
  NoopClassifierBackend,
  TransformersClassifierBackend,
} from "./detectors/classifier.ts";
import {
  getPrivacyContext,
  registerPrivacyContext,
  unregisterPrivacyContext,
} from "./request-registry.ts";
import { PrivacyStreamProcessor } from "./streaming.ts";
import type { PrivacyBlock, PrivacyProtocol, PrivacyVaultSnapshot } from "./types.ts";
import {
  createVaultBackend,
  deriveConversationSeed,
  derivePrivacySession,
  PrivacyVault,
} from "./vault.ts";

const VAULT_BLOB_AAD = "privacy-vault-blob-v1";

export interface VaultBlobPayload {
  version: 1;
  sessionSeed: string;
  snapshot: PrivacyVaultSnapshot;
}

export function sealVaultBlob(ctx: PrivacyContext): string | undefined {
  if (ctx.isOff) return undefined;
  const snapshot = ctx.vault.snapshot();
  if (snapshot.entries.length === 0) return undefined;
  const payload: VaultBlobPayload = {
    version: 1,
    sessionSeed: ctx.sessionSeed ?? ctx.requestId,
    snapshot,
  };
  return sealCredentialWithAad(JSON.stringify(payload), VAULT_BLOB_AAD);
}

export function openVaultBlob(blob: string | undefined): VaultBlobPayload | undefined {
  if (blob === undefined || blob.length === 0) return undefined;
  try {
    const raw = openCredentialWithAad(blob, VAULT_BLOB_AAD);
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const obj = parsed as Record<string, unknown>;
    if (obj["version"] !== 1 || typeof obj["sessionSeed"] !== "string") return undefined;
    const snapshot = obj["snapshot"];
    if (typeof snapshot !== "object" || snapshot === null) return undefined;
    const snap = snapshot as Record<string, unknown>;
    if (snap["version"] !== 1 || !Array.isArray(snap["entries"])) return undefined;
    return {
      version: 1,
      sessionSeed: obj["sessionSeed"],
      snapshot: snap as unknown as PrivacyVaultSnapshot,
    };
  } catch {
    return undefined;
  }
}

export function privacyHeaderMode(c: Context): string | undefined {
  return c.req.header("x-privacy-mode") ?? c.req.header("x-model-proxy-privacy-mode");
}

export function privacySessionSeedFromRequest(c: Context): string | undefined {
  const headers = [
    "x-privacy-session",
    "x-opencode-session",
    "x-session-id",
    "x-conversation-id",
    "x-claude-code-session-id",
  ];
  for (const header of headers) {
    const value = c.req.header(header);
    if (value !== undefined && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export interface CreatePrivacyContextOptions {
  requestId: string;
  model: string;
  modelConfig: ModelRoutingConfig;
  requestDict: Record<string, unknown>;
  headerMode?: string;
  principalId?: string;
  previousVaultBlob?: string;
  sessionSeed?: string;
}

export function createPrivacyContext(
  options: CreatePrivacyContextOptions,
): PrivacyContext | undefined {
  const snapshot = privacyConfigLoader.getSnapshot();
  const policy = privacyConfigLoader.resolveForModel(
    options.modelConfig.privacy,
    options.headerMode,
  );
  if (policy.mode === "off") return undefined;

  const previous = openVaultBlob(options.previousVaultBlob);
  const sessionSeed =
    options.sessionSeed ??
    previous?.sessionSeed ??
    deriveConversationSeed(options.model, options.requestDict) ??
    options.requestId;
  const session = derivePrivacySession(options.principalId, sessionSeed, options.requestId);
  const backend = createVaultBackend(policy.vault.backend);
  const vault = new PrivacyVault({
    sessionKey: session.sessionKey,
    sessionHash: session.sessionHash,
    backend,
    ttlSeconds: policy.vault.ttlSeconds,
    maxEntriesPerSession: policy.vault.maxEntriesPerSession,
  });
  vault.cleanup();
  if (previous !== undefined) vault.restore(previous.snapshot);

  const classifierBackend = policy.detectors.classifier.enabled
    ? new TransformersClassifierBackend(policy.detectors.classifier.model)
    : new NoopClassifierBackend();
  const classifier = new ClassifierService(
    classifierBackend,
    policy.detectors.classifier.timeoutMs,
  );

  const ctx = new PrivacyContext({
    requestId: options.requestId,
    model: options.model,
    policy,
    ruleSet: snapshot.ruleSet,
    vault,
    classifier,
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
    sessionSeed,
  });
  registerPrivacyContext(ctx);
  return ctx;
}

export function requestToolsFromRequest(
  requestDict: Record<string, unknown>,
): unknown[] | undefined {
  const tools = requestDict["tools"];
  return Array.isArray(tools) ? tools : undefined;
}

export function privacyBlockedResponse(
  c: Context,
  protocol: PrivacyProtocol,
  blocked: PrivacyBlock,
): Response {
  const requestId = c.get("requestId") as string | undefined;
  if (requestId !== undefined) {
    getPrivacyContext(requestId)?.finish();
    unregisterPrivacyContext(requestId);
  }
  const status = blocked.status as 400 | 403 | 429 | 500;
  if (protocol === "anthropic") {
    return c.json(formatAnthropicError(status, blocked.message), status);
  }
  return c.json(
    formatOpenAIError(status, blocked.message, "privacy_policy_violation", blocked.ruleId),
    status,
  );
}

export function createPrivacyStreamProcessor(
  ctx: PrivacyContext,
  protocol: PrivacyProtocol,
  requestTools?: unknown[],
  options: { rehydrate?: boolean; recordFindings?: boolean } = {},
): PrivacyStreamProcessor {
  return new PrivacyStreamProcessor(ctx, {
    protocol,
    ...(requestTools !== undefined ? { requestTools } : {}),
    ...(options.rehydrate !== undefined ? { rehydrate: options.rehydrate } : {}),
    ...(options.recordFindings !== undefined ? { recordFindings: options.recordFindings } : {}),
  });
}

export function privacyContextForRequest(
  c: Context,
  options: {
    requestId: string;
    model: string;
    modelConfig: ModelRoutingConfig;
    requestDict: Record<string, unknown>;
    principalId?: string;
    previousVaultBlob?: string;
    sessionSeed?: string;
  },
): PrivacyContext | undefined {
  const headerMode = privacyHeaderMode(c);
  const sessionSeed = options.sessionSeed ?? privacySessionSeedFromRequest(c);
  return createPrivacyContext({
    requestId: options.requestId,
    model: options.model,
    modelConfig: options.modelConfig,
    requestDict: options.requestDict,
    ...(headerMode !== undefined ? { headerMode } : {}),
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
    ...(options.previousVaultBlob !== undefined
      ? { previousVaultBlob: options.previousVaultBlob }
      : {}),
    ...(sessionSeed !== undefined ? { sessionSeed } : {}),
  });
}
