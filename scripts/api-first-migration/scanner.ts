import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { DECISIONS_VERSION, RETIRED_PROVIDERS, isRetiredEnvKey } from "./constants.ts";
import { fail } from "./errors.ts";
import {
  isJsonObject,
  listJsonFiles,
  pathsOverlap,
  readJsonObject,
  readRegularFile,
  requireDirectory,
  requireRegularFile,
  type JsonObject,
} from "./fs-utils.ts";

export interface SourceOptions {
  dataDir: string;
  legacyConfig?: string;
  legacyEnv?: string;
  storageDir?: string;
}

export interface Route extends JsonObject {
  provider: string;
  model: string;
}

export interface ProviderDocument {
  path: string;
  root: string;
  name: string;
  type: string;
  enabled: boolean;
  retired: boolean;
}

export interface ModelDocument {
  path: string;
  root: string;
  logicalName: string;
  raw: JsonObject;
  routes: Route[];
  fallbacks: string[];
  retiredRoutes: Route[];
  survivingRoutes: Route[];
  officialSurvivingRoutes: Route[];
}

export interface SecretDocument {
  path: string;
  bucket: "settings" | "secrets";
  raw: JsonObject;
  values: Record<string, string>;
  retiredKeys: string[];
}

export interface EnvDocument {
  path: string;
  text: string;
  retiredCount: number;
}

export interface ConfigRoot {
  label: "data-dir" | "legacy-config";
  path: string;
  providers: ProviderDocument[];
  models: ModelDocument[];
  secrets: SecretDocument[];
}

export interface Snapshot {
  dataDir: string;
  storageDir?: string;
  legacyEnv?: string;
  roots: ConfigRoot[];
  retiredProviderNames: Set<string>;
  officialProviderNames: Set<string>;
  providers: ProviderDocument[];
  models: ModelDocument[];
  secrets: SecretDocument[];
  env?: EnvDocument;
}

export interface ModelImpact {
  logicalName: string;
  documents: ModelDocument[];
  retiredRouteCount: number;
  survivingRouteCount: number;
  officialSurvivingRouteCount: number;
}

export interface FallbackImpact {
  path: string;
  logicalName: string;
  target: string;
}

export interface Decision {
  logicalName: string;
  action: "retire" | "keep" | "replace";
  modelRoutings?: Route[];
}

export interface PlannedWrite {
  path: string;
  value: JsonObject;
  kind: "model" | "settings" | "secrets";
}

export interface MigrationPlan {
  snapshot: Snapshot;
  affected: ModelImpact[];
  fallbackImpacts: FallbackImpact[];
  unknownProviderReferences: Array<{ path: string; logicalName: string; provider: string }>;
  decisions?: Map<string, Decision>;
  retiredModels: Set<string>;
  writes: PlannedWrite[];
  deletes: string[];
  envText?: string;
  counts: {
    kept: number;
    replaced: number;
    retired: number;
    fallbacksRemoved: number;
    envKeysRemoved: number;
  };
}

function modelNameFromPath(path: string): string {
  return basename(path, ".json");
}

function scanProvider(path: string, root: string): ProviderDocument {
  const raw = readJsonObject(path);
  const fileName = modelNameFromPath(path);
  if (typeof raw.name !== "string" || raw.name.length === 0 || raw.name !== fileName) {
    fail(`Provider name must match its filename: ${path}`);
  }
  if (raw.type !== undefined && (typeof raw.type !== "string" || raw.type.length === 0)) {
    fail(`Provider type must be a non-empty string: ${path}`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    fail(`Provider enabled flag must be boolean: ${path}`);
  }
  const type = raw.type ?? "openai-compat";
  return {
    path,
    root,
    name: raw.name,
    type,
    enabled: raw.enabled ?? true,
    retired: RETIRED_PROVIDERS.has(raw.name) || RETIRED_PROVIDERS.has(type),
  };
}

function scanModel(
  path: string,
  root: string,
  retiredProviderNames: Set<string>,
  officialProviderNames: Set<string>,
): ModelDocument {
  const raw = readJsonObject(path);
  const logicalName = modelNameFromPath(path);
  if (raw.logical_name !== logicalName) {
    fail(`Model logical_name must match its filename: ${path}`);
  }
  if (!Array.isArray(raw.model_routings)) fail(`model_routings must be an array: ${path}`);
  const routes = raw.model_routings.map((candidate, index): Route => {
    if (!isJsonObject(candidate)) fail(`Invalid route at index ${index}: ${path}`);
    if (
      typeof candidate.provider !== "string" ||
      candidate.provider.length === 0 ||
      typeof candidate.model !== "string" ||
      candidate.model.length === 0
    ) {
      fail(`Route requires non-empty provider/model at index ${index}: ${path}`);
    }
    return candidate as Route;
  });
  if (raw.fallback_model_routings !== undefined && !Array.isArray(raw.fallback_model_routings)) {
    fail(`fallback_model_routings must be an array: ${path}`);
  }
  const fallbacks = (raw.fallback_model_routings ?? []).map((candidate, index) => {
    if (typeof candidate !== "string" || candidate.length === 0) {
      fail(`Invalid fallback model at index ${index}: ${path}`);
    }
    return candidate;
  });
  const retiredRoutes = routes.filter((route) => retiredProviderNames.has(route.provider));
  const survivingRoutes = routes.filter((route) => !retiredProviderNames.has(route.provider));
  const officialSurvivingRoutes = survivingRoutes.filter((route) =>
    officialProviderNames.has(route.provider),
  );
  return {
    path,
    root,
    logicalName,
    raw,
    routes,
    fallbacks,
    retiredRoutes,
    survivingRoutes,
    officialSurvivingRoutes,
  };
}

function scanSecretFile(path: string, bucket: "settings" | "secrets"): SecretDocument | undefined {
  if (!existsSync(path)) return undefined;
  const raw = readJsonObject(path);
  if (raw.version !== 1 || !isJsonObject(raw[bucket])) {
    fail(`Expected version 1 and a ${bucket} object: ${path}`);
  }
  const source = raw[bucket] as JsonObject;
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") fail(`Stored values must be strings; key ${key}: ${path}`);
    values[key] = value;
  }
  return {
    path,
    bucket,
    raw,
    values,
    retiredKeys: Object.keys(values).filter(isRetiredEnvKey).sort(),
  };
}

/** Parse assignment boundaries only. Values are never decoded, printed, or normalized. */
export function transformLegacyEnv(text: string, path: string): { text: string; removed: number } {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const hadFinalNewline = text.endsWith("\n") || text.endsWith("\r");
  const lines = text.split(/\r?\n/);
  if (hadFinalNewline) lines.pop();
  const kept: string[] = [];
  let removed = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      kept.push(line);
      continue;
    }
    const match = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/.exec(trimmed);
    if (match === null) {
      fail(
        `Malformed legacy .env line (contents suppressed): ${path}. Every non-comment line must be a single-line KEY=value assignment; multi-line quoted values are not supported — collapse them to one line (e.g. with \\n escapes) and retry.`,
      );
    }
    if (isRetiredEnvKey(match[1]!)) removed += 1;
    else kept.push(line);
  }
  const output = kept.join(newline) + (hadFinalNewline && kept.length > 0 ? newline : "");
  return { text: output, removed };
}

export function scanSources(options: SourceOptions): Snapshot {
  const dataDir = requireDirectory(options.dataDir, "Data directory");
  const storageDir =
    options.storageDir === undefined
      ? undefined
      : requireDirectory(options.storageDir, "Storage directory");
  const legacyEnv =
    options.legacyEnv === undefined
      ? undefined
      : requireRegularFile(options.legacyEnv, "Legacy .env");
  const rootInputs: Array<{ label: "data-dir" | "legacy-config"; path: string }> = [
    { label: "data-dir", path: join(dataDir, "config") },
  ];
  if (options.legacyConfig !== undefined) {
    rootInputs.push({
      label: "legacy-config",
      path: requireDirectory(options.legacyConfig, "Legacy config"),
    });
  }
  if (rootInputs.length === 2 && pathsOverlap(rootInputs[0]!.path, rootInputs[1]!.path)) {
    fail(
      `Data and legacy config roots must not overlap: ${rootInputs[0]!.path} / ${rootInputs[1]!.path}`,
    );
  }

  const providers: ProviderDocument[] = [];
  const retiredProviderNames = new Set(RETIRED_PROVIDERS);
  const officialProviderNames = new Set<string>();
  const rootScans: Array<{
    label: "data-dir" | "legacy-config";
    path: string;
    providers: ProviderDocument[];
    secretFiles: SecretDocument[];
  }> = [];

  for (const input of rootInputs) {
    const rootProviders = listJsonFiles(join(input.path, "providers")).map((path) =>
      scanProvider(path, input.path),
    );
    providers.push(...rootProviders);
    for (const provider of rootProviders) {
      if (provider.retired) retiredProviderNames.add(provider.name);
    }
    const secretFiles = [
      scanSecretFile(join(input.path, "settings.json"), "settings"),
      scanSecretFile(join(input.path, "secrets.json"), "secrets"),
    ].filter((document): document is SecretDocument => document !== undefined);
    rootScans.push({ ...input, providers: rootProviders, secretFiles });
  }
  const providersByName = new Map<string, ProviderDocument[]>();
  for (const provider of providers) {
    const entries = providersByName.get(provider.name) ?? [];
    entries.push(provider);
    providersByName.set(provider.name, entries);
  }
  for (const [name, configured] of providersByName) {
    // Conflicting enablement across roots is not treated as an official survivor.
    if (configured.every((provider) => !provider.retired && provider.enabled)) {
      officialProviderNames.add(name);
    }
  }

  const roots: ConfigRoot[] = [];
  const models: ModelDocument[] = [];
  const secrets: SecretDocument[] = [];
  for (const root of rootScans) {
    const rootModels = listJsonFiles(join(root.path, "models")).map((path) =>
      scanModel(path, root.path, retiredProviderNames, officialProviderNames),
    );
    models.push(...rootModels);
    secrets.push(...root.secretFiles);
    roots.push({
      label: root.label,
      path: root.path,
      providers: root.providers,
      models: rootModels,
      secrets: root.secretFiles,
    });
  }

  let env: EnvDocument | undefined;
  if (legacyEnv !== undefined) {
    const text = readRegularFile(legacyEnv).toString("utf8");
    env = { path: legacyEnv, text, retiredCount: transformLegacyEnv(text, legacyEnv).removed };
  }

  return {
    dataDir,
    storageDir,
    legacyEnv,
    roots,
    retiredProviderNames,
    officialProviderNames,
    providers,
    models,
    secrets,
    env,
  };
}

function groupImpacts(snapshot: Snapshot): ModelImpact[] {
  const byName = new Map<string, ModelDocument[]>();
  for (const document of snapshot.models) {
    const existing = byName.get(document.logicalName) ?? [];
    existing.push(document);
    byName.set(document.logicalName, existing);
  }
  const impacts: ModelImpact[] = [];
  for (const [logicalName, documents] of byName) {
    const retiredRouteCount = documents.reduce(
      (sum, document) => sum + document.retiredRoutes.length,
      0,
    );
    const survivingRouteCount = documents.reduce(
      (sum, document) => sum + document.survivingRoutes.length,
      0,
    );
    const officialSurvivingRouteCount = documents.reduce(
      (sum, document) => sum + document.officialSurvivingRoutes.length,
      0,
    );
    if (retiredRouteCount > 0 || survivingRouteCount === 0 || officialSurvivingRouteCount === 0) {
      impacts.push({
        logicalName,
        documents,
        retiredRouteCount,
        survivingRouteCount,
        officialSurvivingRouteCount,
      });
    }
  }
  return impacts.sort((a, b) => a.logicalName.localeCompare(b.logicalName));
}

const DECISION_KEYS = new Set(["logical_name", "action", "model_routings"]);
const ROUTE_KEYS = new Set([
  "wire_protocol",
  "route_id",
  "access_tags",
  "provider",
  "model",
  "base_url",
  "api_key_env",
  "timeout_seconds",
  "nonstream_timeout_seconds",
  "cooldown_seconds",
  "context_window",
  "capabilities",
  "egress_proxy_env",
  "auth_mode",
  "openai_body_defaults",
  "openai_body_extensions",
  "pricing",
  "require_client_user_agent",
  "rate_limit_retry",
]);

function assertOnlyKeys(value: JsonObject, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`Unknown field '${key}' in ${label}`);
  }
}

function optionalString(route: JsonObject, key: string, model: string): void {
  if (route[key] !== undefined && (typeof route[key] !== "string" || route[key].length === 0)) {
    fail(`Replacement route field '${key}' must be a non-empty string: ${model}`);
  }
}

function optionalInteger(route: JsonObject, key: string, minimum: number, model: string): void {
  const value = route[key];
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isInteger(value) || value < minimum)
  ) {
    fail(`Replacement route field '${key}' must be an integer >= ${minimum}: ${model}`);
  }
}

function optionalStringArray(route: JsonObject, key: string, model: string): void {
  const value = route[key];
  if (
    value !== undefined &&
    (!Array.isArray(value) ||
      value.some((entry) => typeof entry !== "string" || entry.length === 0))
  ) {
    fail(`Replacement route field '${key}' must be a string array: ${model}`);
  }
}

function validateReplacementRoute(
  candidate: unknown,
  logicalName: string,
  snapshot: Snapshot,
): Route {
  if (!isJsonObject(candidate)) fail(`Replacement routes must be objects: ${logicalName}`);
  assertOnlyKeys(candidate, ROUTE_KEYS, `replacement route for ${logicalName}`);
  if (
    typeof candidate.provider !== "string" ||
    candidate.provider.length === 0 ||
    typeof candidate.model !== "string" ||
    candidate.model.length === 0
  ) {
    fail(`Replacement route requires non-empty provider/model: ${logicalName}`);
  }
  if (snapshot.retiredProviderNames.has(candidate.provider)) {
    fail(`Replacement route uses retired provider '${candidate.provider}': ${logicalName}`);
  }
  if (!snapshot.officialProviderNames.has(candidate.provider)) {
    fail(
      `Replacement route uses unknown/disabled provider '${candidate.provider}': ${logicalName}`,
    );
  }
  for (const key of ["route_id", "base_url", "egress_proxy_env", "require_client_user_agent"]) {
    optionalString(candidate, key, logicalName);
  }
  if (candidate.base_url !== undefined) {
    try {
      new URL(candidate.base_url as string);
    } catch {
      fail(`Replacement route base_url must be a valid URL: ${logicalName}`);
    }
  }
  for (const key of ["access_tags", "api_key_env"])
    optionalStringArray(candidate, key, logicalName);
  for (const key of ["timeout_seconds", "nonstream_timeout_seconds", "context_window"]) {
    optionalInteger(candidate, key, 1, logicalName);
  }
  optionalInteger(candidate, "cooldown_seconds", 0, logicalName);
  if (
    candidate.wire_protocol !== undefined &&
    !["openai", "anthropic", "responses"].includes(candidate.wire_protocol as string)
  ) {
    fail(`Invalid replacement wire_protocol: ${logicalName}`);
  }
  if (
    candidate.auth_mode !== undefined &&
    !["public", "key"].includes(candidate.auth_mode as string)
  ) {
    fail(`Invalid replacement auth_mode: ${logicalName}`);
  }
  for (const key of ["openai_body_defaults", "openai_body_extensions", "pricing"]) {
    if (candidate[key] !== undefined && !isJsonObject(candidate[key])) {
      fail(`Replacement route field '${key}' must be an object: ${logicalName}`);
    }
  }
  if (candidate.capabilities !== undefined) {
    if (!isJsonObject(candidate.capabilities))
      fail(`Replacement capabilities must be an object: ${logicalName}`);
    assertOnlyKeys(
      candidate.capabilities,
      new Set(["multimodal"]),
      `replacement capabilities for ${logicalName}`,
    );
    if (
      candidate.capabilities.multimodal !== undefined &&
      typeof candidate.capabilities.multimodal !== "boolean"
    ) {
      fail(`Replacement multimodal capability must be boolean: ${logicalName}`);
    }
  }
  if (candidate.rate_limit_retry !== undefined) {
    const retry = candidate.rate_limit_retry;
    if (!isJsonObject(retry))
      fail(`Replacement rate_limit_retry must be an object: ${logicalName}`);
    assertOnlyKeys(
      retry,
      new Set(["max_retries", "base_delay_seconds", "max_delay_seconds", "max_total_seconds"]),
      `replacement rate_limit_retry for ${logicalName}`,
    );
    optionalInteger(retry, "max_retries", 0, logicalName);
    if (typeof retry.max_retries === "number" && retry.max_retries > 10) {
      fail(`Replacement max_retries must be <= 10: ${logicalName}`);
    }
    for (const key of ["base_delay_seconds", "max_delay_seconds", "max_total_seconds"]) {
      const value = retry[key];
      if (
        value !== undefined &&
        (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      ) {
        fail(`Replacement retry field '${key}' must be positive: ${logicalName}`);
      }
    }
  }
  return candidate as Route;
}

export function loadDecisions(path: string, snapshot: Snapshot): Map<string, Decision> {
  requireRegularFile(path, "Decisions file");
  const raw = readJsonObject(path);
  assertOnlyKeys(raw, new Set(["version", "decisions"]), "decisions file");
  if (raw.version !== DECISIONS_VERSION || !Array.isArray(raw.decisions)) {
    fail(`Decisions file requires version ${DECISIONS_VERSION} and a decisions array: ${path}`);
  }
  const decisions = new Map<string, Decision>();
  for (const candidate of raw.decisions) {
    if (!isJsonObject(candidate)) fail(`Every decision must be an object: ${path}`);
    assertOnlyKeys(candidate, DECISION_KEYS, `decision in ${path}`);
    if (typeof candidate.logical_name !== "string" || candidate.logical_name.length === 0) {
      fail(`Decision logical_name must be a non-empty string: ${path}`);
    }
    if (decisions.has(candidate.logical_name))
      fail(`Duplicate decision for model '${candidate.logical_name}'`);
    if (
      candidate.action !== "retire" &&
      candidate.action !== "keep" &&
      candidate.action !== "replace"
    ) {
      fail(`Decision for '${candidate.logical_name}' must explicitly be retire, keep, or replace`);
    }
    const decision: Decision = { logicalName: candidate.logical_name, action: candidate.action };
    if (candidate.action === "replace") {
      if (!Array.isArray(candidate.model_routings) || candidate.model_routings.length === 0) {
        fail(
          `Replace decision requires at least one model_routings route: ${candidate.logical_name}`,
        );
      }
      decision.modelRoutings = candidate.model_routings.map((route) =>
        validateReplacementRoute(route, candidate.logical_name as string, snapshot),
      );
    } else if (candidate.model_routings !== undefined) {
      fail(`model_routings is only valid for replace decisions: ${candidate.logical_name}`);
    }
    decisions.set(decision.logicalName, decision);
  }
  return decisions;
}

function routesEqual(a: Route[], b: Route[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function currentModelIsAlreadySatisfied(
  decision: Decision,
  documents: ModelDocument[],
  snapshot: Snapshot,
): boolean {
  if (decision.action === "retire") return documents.length === 0;
  if (documents.length === 0) return false;
  if (decision.action === "keep") {
    return documents.every(
      (document) =>
        document.retiredRoutes.length === 0 &&
        document.routes.length > 0 &&
        document.routes.every((route) => snapshot.officialProviderNames.has(route.provider)),
    );
  }
  return documents.every((document) => routesEqual(document.routes, decision.modelRoutings!));
}

export function buildMigrationPlan(
  snapshot: Snapshot,
  decisions?: Map<string, Decision>,
): MigrationPlan {
  const affected = groupImpacts(snapshot);
  const affectedByName = new Map(affected.map((impact) => [impact.logicalName, impact]));
  const modelsByName = new Map<string, ModelDocument[]>();
  for (const document of snapshot.models) {
    const entries = modelsByName.get(document.logicalName) ?? [];
    entries.push(document);
    modelsByName.set(document.logicalName, entries);
  }

  if (decisions !== undefined) {
    for (const impact of affected) {
      if (!decisions.has(impact.logicalName))
        fail(`Missing explicit decision for affected model '${impact.logicalName}'`);
    }
    for (const [logicalName, decision] of decisions) {
      const documents = modelsByName.get(logicalName) ?? [];
      if (affectedByName.has(logicalName)) continue;
      // Safe repeat-run exception: a decision that is already fully satisfied is a no-op.
      if (!currentModelIsAlreadySatisfied(decision, documents, snapshot)) {
        fail(`Decision references an unknown or unaffected model '${logicalName}'`);
      }
    }
  }

  const retiredModels = new Set<string>();
  if (decisions !== undefined) {
    for (const [logicalName, decision] of decisions) {
      if (decision.action === "retire") retiredModels.add(logicalName);
    }
    for (const impact of affected) {
      const decision = decisions.get(impact.logicalName)!;
      if (decision.action === "keep") {
        for (const document of impact.documents) {
          if (
            document.survivingRoutes.length === 0 ||
            document.survivingRoutes.some(
              (route) => !snapshot.officialProviderNames.has(route.provider),
            )
          ) {
            fail(
              `Keep requires at least one surviving official primary route in every config root: ${impact.logicalName}`,
            );
          }
        }
      }
    }
  } else {
    for (const impact of affected) {
      if (impact.survivingRouteCount === 0) retiredModels.add(impact.logicalName);
    }
  }

  if (decisions !== undefined) {
    for (const document of snapshot.models) {
      for (const target of document.fallbacks) {
        if (!modelsByName.has(target) && !retiredModels.has(target)) {
          fail(`Fallback references unknown model '${target}': ${document.path}`);
        }
      }
    }
  }

  const fallbackImpacts: FallbackImpact[] = [];
  for (const document of snapshot.models) {
    for (const target of document.fallbacks) {
      if (retiredModels.has(target))
        fallbackImpacts.push({ path: document.path, logicalName: document.logicalName, target });
    }
  }

  const unknownProviderReferences: Array<{ path: string; logicalName: string; provider: string }> =
    [];
  for (const document of snapshot.models) {
    for (const route of document.routes) {
      if (
        !snapshot.retiredProviderNames.has(route.provider) &&
        !snapshot.officialProviderNames.has(route.provider)
      ) {
        unknownProviderReferences.push({
          path: document.path,
          logicalName: document.logicalName,
          provider: route.provider,
        });
      }
    }
  }
  if (decisions !== undefined) {
    for (const reference of unknownProviderReferences) {
      const decision = decisions.get(reference.logicalName);
      const discarded =
        decision?.action === "retire" ||
        (decision?.action === "replace" && affectedByName.has(reference.logicalName));
      if (!discarded) {
        fail(
          `Unknown/disabled provider '${reference.provider}' would survive migration: ${reference.path}`,
        );
      }
    }
  }

  const writes: PlannedWrite[] = [];
  const deletes: string[] = snapshot.providers
    .filter((provider) => provider.retired)
    .map((provider) => provider.path);
  let fallbacksRemoved = 0;
  let kept = 0;
  let replaced = 0;
  let retired = 0;

  if (decisions !== undefined) {
    for (const document of snapshot.models) {
      const impact = affectedByName.get(document.logicalName);
      const decision = decisions.get(document.logicalName);
      if (decision?.action === "retire") {
        if (impact !== undefined) {
          deletes.push(document.path);
          retired += 1;
        }
        continue;
      }
      let routes = document.routes;
      if (impact !== undefined && decision?.action === "keep") {
        routes = document.survivingRoutes;
        kept += 1;
      } else if (impact !== undefined && decision?.action === "replace") {
        routes = decision.modelRoutings!;
        replaced += 1;
      }
      const fallbacks = document.fallbacks.filter((target) => !retiredModels.has(target));
      fallbacksRemoved += document.fallbacks.length - fallbacks.length;
      const routesChanged = !routesEqual(routes, document.routes);
      const fallbacksChanged = fallbacks.length !== document.fallbacks.length;
      if (!routesChanged && !fallbacksChanged) continue;
      const value: JsonObject = { ...document.raw, model_routings: routes };
      if (document.raw.fallback_model_routings !== undefined || fallbacks.length > 0) {
        value.fallback_model_routings = fallbacks;
      }
      writes.push({ path: document.path, value, kind: "model" });
    }

    for (const secret of snapshot.secrets) {
      if (secret.retiredKeys.length === 0) continue;
      const values = { ...secret.values };
      for (const key of secret.retiredKeys) delete values[key];
      writes.push({
        path: secret.path,
        value: { ...secret.raw, [secret.bucket]: values },
        kind: secret.bucket,
      });
    }
  }

  let envText: string | undefined;
  let envKeysRemoved = snapshot.secrets.reduce(
    (sum, secret) => sum + (decisions === undefined ? 0 : secret.retiredKeys.length),
    0,
  );
  if (snapshot.env !== undefined) {
    const transformed = transformLegacyEnv(snapshot.env.text, snapshot.env.path);
    envText = transformed.text;
    if (decisions !== undefined) envKeysRemoved += transformed.removed;
  }

  return {
    snapshot,
    affected,
    fallbackImpacts,
    unknownProviderReferences,
    decisions,
    retiredModels,
    writes,
    deletes: [...new Set(deletes)].sort(),
    envText,
    counts: {
      kept,
      replaced,
      retired,
      fallbacksRemoved,
      envKeysRemoved,
    },
  };
}

export function makeDecisionTemplate(plan: MigrationPlan): JsonObject {
  return {
    version: DECISIONS_VERSION,
    decisions: plan.affected.map((impact) => ({
      logical_name: impact.logicalName,
      action: null,
    })),
  };
}
