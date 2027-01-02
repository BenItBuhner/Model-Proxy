import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";

import {
  PrivacyConfigSchema,
  PrivacyRuleSchema,
  type PrivacyRule,
} from "@model-proxy/contracts/schemas/privacy.ts";
import { modelConfigLoader } from "../../config/model-loader.ts";
import { patchModelConfig, readModelConfig } from "../../config/model-writer.ts";
import {
  mergeCustomRulesFile,
  privacyConfigLoader,
  ruleMetadata,
  writeCustomRulesFile,
  writePrivacyPolicyFile,
} from "../../privacy/config.ts";
import { recentPrivacyFindings } from "../../privacy/audit.ts";
import { PrivacyContext } from "../../privacy/context.ts";
import {
  ClassifierService,
  NoopClassifierBackend,
  TransformersClassifierBackend,
} from "../../privacy/detectors/classifier.ts";
import { getPrivacyMetricsSnapshot } from "../../privacy/metrics.ts";
import { resolvePrivacyPolicy } from "../../privacy/policy.ts";
import { createVaultBackend, derivePrivacySession, PrivacyVault } from "../../privacy/vault.ts";
import { principal, requireAuth } from "../auth.ts";
import { isSameOriginMutation } from "../same-origin.ts";
import { readJsonObject } from "../read-json-object.ts";

function canManagePrivacy(c: Context): boolean {
  const p = principal(c);
  if (p === undefined) return false;
  if (p.authMethod === "session" || p.authMethod === "admin-key" || p.authMethod === "no-auth") {
    return p.isOwner || p.role === "admin";
  }
  if (p.isOwner) return true;
  if (p.role !== "admin") return false;
  return (
    p.scopes.includes("*") ||
    p.scopes.includes("admin") ||
    p.scopes.includes("privacy") ||
    p.scopes.includes("privacy:manage")
  );
}

const testBenchHits = new Map<string, number[]>();

function allowTestBench(principalId: string): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const hits = (testBenchHits.get(principalId) ?? []).filter((at) => at > windowStart);
  if (hits.length >= 60) {
    testBenchHits.set(principalId, hits);
    return false;
  }
  hits.push(now);
  testBenchHits.set(principalId, hits);
  return true;
}

export function createPrivacyAdminRoutes(): Hono {
  const app = new Hono();
  const gate = requireAuth({ allowSession: true });

  app.use("/v1/admin/privacy", gate);
  app.use("/v1/admin/privacy/*", gate);

  app.get("/v1/admin/privacy/status", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    const snapshot = privacyConfigLoader.getSnapshot();
    const policy = snapshot.policy;
    return c.json({
      mode: policy.mode,
      profile: policy.profile,
      policy,
      version: snapshot.version,
      errors: snapshot.errors,
      rules: snapshot.rules.map(ruleMetadata),
      rule_counts: {
        total: snapshot.rules.length,
        literals: snapshot.ruleSet.literalRules.length,
        regex: snapshot.ruleSet.regexRules.length,
        command: snapshot.ruleSet.commandRules.length,
        literal_patterns: snapshot.ruleSet.literalMatcher.patternCount,
        regex_compiled: snapshot.ruleSet.regexMatcher.ruleCount,
      },
      classifier: {
        enabled: policy.detectors.classifier.enabled,
        model: policy.detectors.classifier.model,
        backend: policy.detectors.classifier.enabled ? "transformers" : "noop",
        threshold: policy.detectors.classifier.threshold,
        timeout_ms: policy.detectors.classifier.timeoutMs,
      },
      vault: {
        backend: policy.vault.backend,
        ttl_seconds: policy.vault.ttlSeconds,
        max_entries_per_session: policy.vault.maxEntriesPerSession,
      },
      findings: recentPrivacyFindings(50),
      metrics: getPrivacyMetricsSnapshot(),
    });
  });

  app.get("/v1/admin/privacy/metrics", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    return c.json(getPrivacyMetricsSnapshot());
  });

  app.get("/v1/admin/privacy/models", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    const models: Array<{ name: string; privacy?: unknown }> = [];
    for (const name of modelConfigLoader.getAvailableModels()) {
      try {
        const config = readModelConfig(name);
        models.push({ name, ...(config.privacy !== undefined ? { privacy: config.privacy } : {}) });
      } catch {
        // Skip unreadable model configs; the admin UI only needs editable ones.
      }
    }
    return c.json({ models });
  });

  app.put("/v1/admin/privacy/models/:name", async (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    const name = c.req.param("name");
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return c.json({ error: "Invalid model name" }, 400);
    const body = await readJsonObject(c);
    const parsed = PrivacyConfigSchema.safeParse(body["privacy"]);
    if (!parsed.success) {
      return c.json({ error: `Invalid model privacy override: ${parsed.error.message}` }, 400);
    }
    try {
      const saved = patchModelConfig(name, { privacy: parsed.data });
      return c.json({ name, privacy: saved.privacy });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/v1/admin/privacy/policy", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    const snapshot = privacyConfigLoader.getSnapshot();
    return c.json({
      policy: snapshot.globalConfig,
      resolved: snapshot.policy,
      version: snapshot.version,
      errors: snapshot.errors,
    });
  });

  app.put("/v1/admin/privacy/policy", async (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    const body = await readJsonObject(c);
    const parsed = PrivacyConfigSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: `Invalid privacy policy: ${parsed.error.message}` }, 400);
    }
    const saved = writePrivacyPolicyFile(parsed.data);
    const snapshot = privacyConfigLoader.getSnapshot();
    return c.json({
      policy: saved,
      resolved: snapshot.policy,
      version: snapshot.version,
      errors: snapshot.errors,
    });
  });

  app.get("/v1/admin/privacy/rules", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    const snapshot = privacyConfigLoader.getSnapshot();
    return c.json({
      rules: snapshot.rules.map(ruleMetadata),
      errors: snapshot.errors,
    });
  });

  app.post("/v1/admin/privacy/rules", async (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    const body = await readJsonObject(c);
    const rawRules = Array.isArray(body["rules"]) ? body["rules"] : [body];
    const rules: PrivacyRule[] = [];
    for (const raw of rawRules) {
      const parsed = PrivacyRuleSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: `Invalid privacy rule: ${parsed.error.message}` }, 400);
      }
      rules.push(parsed.data);
    }
    try {
      const saved = mergeCustomRulesFile(rules);
      const snapshot = privacyConfigLoader.getSnapshot();
      return c.json({
        rules: saved.map(ruleMetadata),
        version: snapshot.version,
        errors: snapshot.errors,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete("/v1/admin/privacy/rules", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    try {
      writeCustomRulesFile([]);
      const snapshot = privacyConfigLoader.getSnapshot();
      return c.json({ rules: [], version: snapshot.version, errors: snapshot.errors });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/v1/admin/privacy/findings", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    const limit = Math.max(
      1,
      Math.min(500, Number.parseInt(c.req.query("limit") ?? "100", 10) || 100),
    );
    return c.json({ findings: recentPrivacyFindings(limit) });
  });

  app.post("/v1/admin/privacy/test", async (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    const p = principal(c);
    if (!allowTestBench(p?.id ?? "admin"))
      return c.json({ error: "Test bench rate limit exceeded" }, 429);
    const body = await readJsonObject(c);
    const text = typeof body["text"] === "string" ? body["text"] : undefined;
    const toolCall =
      typeof body["toolCall"] === "object" && body["toolCall"] !== null
        ? (body["toolCall"] as Record<string, unknown>)
        : undefined;
    if (text === undefined && toolCall === undefined) {
      return c.json({ error: "Provide 'text' and/or 'toolCall'" }, 400);
    }
    const snapshot = privacyConfigLoader.getSnapshot();
    const requestedMode =
      body["mode"] === "off" || body["mode"] === "audit" || body["mode"] === "enforce"
        ? body["mode"]
        : snapshot.policy.mode === "off"
          ? "enforce"
          : snapshot.policy.mode;
    const policy = resolvePrivacyPolicy(
      { ...snapshot.globalConfig, mode: requestedMode },
      undefined,
    );
    const requestId = `admin-test-${randomUUID()}`;
    const session = derivePrivacySession(p?.id, `admin-test-${requestId}`, requestId);
    const vault = new PrivacyVault({
      sessionKey: session.sessionKey,
      sessionHash: session.sessionHash,
      backend: createVaultBackend("memory"),
      ttlSeconds: 300,
      maxEntriesPerSession: 1000,
    });
    const classifier = new ClassifierService(
      policy.detectors.classifier.enabled
        ? new TransformersClassifierBackend(policy.detectors.classifier.model)
        : new NoopClassifierBackend(),
      policy.detectors.classifier.timeoutMs,
    );
    const ctx = new PrivacyContext({
      requestId,
      model: "admin-test-bench",
      policy,
      ruleSet: snapshot.ruleSet,
      vault,
      classifier,
      sessionSeed: session.seedUsed,
      recordAudit: false,
    });
    let inboundText: string | undefined;
    let outboundText: string | undefined;
    if (text !== undefined) {
      await ctx.prepareClassifier([text]);
      const inbound = ctx.sanitizeText(text, { direction: "inbound", fieldPath: "text" });
      inboundText = inbound.text;
      const outbound = ctx.sanitizeText(inbound.text, { direction: "outbound", fieldPath: "text" });
      outboundText = outbound.text;
    }
    let toolCallResult: unknown;
    if (toolCall !== undefined) {
      const name = typeof toolCall["name"] === "string" ? toolCall["name"] : "";
      if (name.length === 0) return c.json({ error: "toolCall.name is required" }, 400);
      const rawArgs = toolCall["arguments"];
      const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
      await ctx.prepareRequest({ toolCall: { name, arguments: args } });
      const synthetic = {
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "admin_test_call",
                  type: "function",
                  function: { name, arguments: args },
                },
              ],
            },
          },
        ],
      };
      const sanitized = ctx.sanitizeResponse(synthetic, "openai");
      toolCallResult = {
        response: sanitized.response,
        blocked: sanitized.blocked,
      };
    }
    return c.json({
      mode: policy.mode,
      profile: policy.profile,
      classifier: {
        enabled: policy.detectors.classifier.enabled,
        backend: classifier.backendId,
      },
      inbound: inboundText,
      outbound: outboundText,
      toolCall: toolCallResult,
      findings: ctx.findings,
      blocked: ctx.blocked,
    });
  });

  app.post("/v1/admin/privacy/reload", (c) => {
    if (!canManagePrivacy(c)) return c.json({ error: "Forbidden" }, 403);
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    const snapshot = privacyConfigLoader.reload();
    return c.json({
      version: snapshot.version,
      errors: snapshot.errors,
      rules: snapshot.rules.map(ruleMetadata),
    });
  });

  return app;
}
