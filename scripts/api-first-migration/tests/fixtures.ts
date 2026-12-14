import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const CANARIES = {
  provider: "provider-config-secret-3f512b3d",
  codex: "codex-secret-never-print-91a7",
  supergrok: "sealed:supergrok-never-decrypt-72bd",
  prism: "prism-secret-never-print-913e",
  deepseek: "sealed:official-deepseek-preserve-55ac",
  kimi: "sealed:official-kimi-preserve-133d",
  openai: "sealed:official-openai-preserve-a199",
  database: "database-token-never-select-or-print-f013",
  external: "external-credential-must-not-be-touched-81a2",
} as const;

export interface Fixture {
  root: string;
  dataDir: string;
  storageDir: string;
  legacyConfig: string;
  legacyEnv: string;
  decisions: string;
  databasePath: string;
  externalCredentialPath: string;
  db: Database;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/** Loose view over the JSON documents the tests read back (decisions, models, config stores). */
export interface TestJsonDocument {
  decisions: Array<{ logical_name: string; action: unknown; model_routings?: unknown }>;
  logical_name?: string;
  model_routings: Array<{ provider: string; model: string; timeout_seconds?: number }>;
  fallback_model_routings?: string[];
  timeout_seconds?: number;
  context_window?: number;
  settings: Record<string, string>;
  secrets: Record<string, string>;
}

export function readJson(path: string): TestJsonDocument {
  return JSON.parse(readFileSync(path, "utf8"));
}

function provider(name: string, type = "openai-compat", enabled = true) {
  return {
    name,
    type,
    enabled,
    display_name: `${name} synthetic fixture`,
    api_keys: { default_value: CANARIES.provider, env_var_patterns: [] },
  };
}

function model(
  logicalName: string,
  routes: Array<Record<string, unknown>>,
  fallbacks: string[] = [],
  extra: Record<string, unknown> = {},
) {
  return {
    logical_name: logicalName,
    timeout_seconds: 180,
    default_cooldown_seconds: 30,
    buffer_partial_tool_calls: true,
    model_routings: routes,
    fallback_model_routings: fallbacks,
    ...extra,
  };
}

export function validDecisions() {
  return {
    version: 1,
    decisions: [
      { logical_name: "mixed", action: "keep" },
      { logical_name: "doomed", action: "retire" },
      {
        logical_name: "alias",
        action: "replace",
        model_routings: [{ provider: "deepseek", model: "deepseek-chat", timeout_seconds: 45 }],
      },
    ],
  };
}

export function createFixture(): Fixture {
  const preferredBase = join(tmpdir(), "opencode");
  mkdirSync(preferredBase, { recursive: true });
  const root = mkdtempSync(join(preferredBase, "api-first-migration-test-"));
  const dataDir = join(root, "data");
  const storageDir = join(root, "split-storage");
  const legacyConfig = join(root, "legacy-config");
  const legacyEnv = join(root, "legacy.env");
  const decisions = join(root, "decisions.json");
  const databasePath = join(storageDir, "operational", "model-proxy.sqlite");
  const externalCredentialPath = join(root, "external", "codex-auth.json");
  const dataProviders = join(dataDir, "config", "providers");
  const dataModels = join(dataDir, "config", "models");
  const legacyProviders = join(legacyConfig, "providers");
  const legacyModels = join(legacyConfig, "models");

  for (const [name, type] of [
    ["codex", "codex-oauth"],
    ["supergrok", "supergrok"],
    ["kimi-web", "kimi-web"],
    // DeepSeek Web used an untyped OpenAI-compatible sidecar provider.
    ["deepseek-web", "openai-compat"],
    ["custom-consumer", "opencode"],
    ["nvidia", "openai-compat"],
    ["deepseek", "openai-compat"],
  ]) {
    writeJson(join(dataProviders, `${name}.json`), provider(name, type));
  }
  writeJson(join(legacyProviders, "codex.json"), provider("codex", "codex"));
  writeJson(join(legacyProviders, "prism-astra.json"), provider("prism-astra", "prism-astra"));
  writeJson(join(legacyProviders, "nvidia.json"), provider("nvidia"));
  writeJson(join(legacyProviders, "deepseek.json"), provider("deepseek"));

  writeJson(
    join(dataModels, "mixed.json"),
    model(
      "mixed",
      [
        { provider: "codex", model: "gpt-subscription" },
        { provider: "nvidia", model: "nvidia/official" },
      ],
      ["doomed", "stable"],
      { timeout_seconds: 123 },
    ),
  );
  writeJson(
    join(dataModels, "doomed.json"),
    model("doomed", [
      { provider: "supergrok", model: "grok-web" },
      { provider: "deepseek-web", model: "deepseek-web-instant" },
    ]),
  );
  writeJson(
    join(dataModels, "alias.json"),
    model(
      "alias",
      [
        { provider: "custom-consumer", model: "consumer-model" },
        { provider: "nvidia", model: "old-route" },
      ],
      ["doomed"],
      { context_window: 8192 },
    ),
  );
  writeJson(
    join(dataModels, "stable.json"),
    model("stable", [{ provider: "nvidia", model: "stable-model" }], ["doomed"]),
  );

  writeJson(
    join(legacyModels, "mixed.json"),
    model(
      "mixed",
      [
        { provider: "codex", model: "legacy-subscription" },
        { provider: "deepseek", model: "legacy-official" },
      ],
      ["doomed"],
      { timeout_seconds: 222 },
    ),
  );
  writeJson(
    join(legacyModels, "doomed.json"),
    model("doomed", [{ provider: "codex", model: "legacy-doomed" }]),
  );
  writeJson(
    join(legacyModels, "alias.json"),
    model("alias", [{ provider: "kimi-web", model: "kimi-consumer" }]),
  );
  writeJson(
    join(legacyModels, "stable.json"),
    model("stable", [{ provider: "deepseek", model: "legacy-stable" }]),
  );

  writeJson(join(dataDir, "config", "settings.json"), {
    version: 1,
    settings: {
      CODEX_HOME: CANARIES.codex,
      KIMI_WORKER_TOKEN: CANARIES.codex,
      DEEPSEEK_WEB_COOKIE: CANARIES.codex,
      DSWEB_TOKEN_FILE: CANARIES.codex,
      CHATGPT_SESSION: CANARIES.codex,
      OPENCODE_EGRESS_PROXY_1: CANARIES.codex,
      DEEPSEEK_API_KEY: CANARIES.deepseek,
      KIMI_API_KEY: CANARIES.kimi,
      LOG_LEVEL: "DEBUG",
    },
  });
  writeJson(join(dataDir, "config", "secrets.json"), {
    version: 1,
    secrets: {
      CODEX_OAUTH_TOKEN: CANARIES.codex,
      SUPERGROK_REFRESH_TOKEN: CANARIES.supergrok,
      PRISM_WORKER_TOKEN: CANARIES.prism,
      KIMI_WEB_COOKIE: CANARIES.codex,
      DSWEB_API_KEY: CANARIES.codex,
      DEEPSEEK_API_KEY: CANARIES.deepseek,
      KIMI_API_KEY: CANARIES.kimi,
      OPENAI_API_KEY: CANARIES.openai,
      CLIENT_API_KEY: CANARIES.openai,
    },
  });
  writeJson(join(legacyConfig, "settings.json"), {
    version: 1,
    settings: {
      CODEX_LEGACY: CANARIES.codex,
      KIMI_API_KEY: CANARIES.kimi,
      OFFICIAL_SETTING: "preserved",
    },
  });
  writeFileSync(
    legacyEnv,
    [
      "# synthetic legacy environment",
      "export CODEX_OAUTH_TOKEN=" + CANARIES.codex,
      "SUPERGROK_CLIENT_VERSION=consumer",
      "DSWEB_API_KEY=" + CANARIES.codex,
      "DEEPSEEK_API_KEY=" + CANARIES.deepseek,
      "KIMI_API_KEY=" + CANARIES.kimi,
      "OPENAI_API_KEY=" + CANARIES.openai,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  writeJson(decisions, validDecisions());
  writeJson(join(dataDir, "responses", "archive.json"), {
    preserved: true,
    response: "synthetic response",
  });
  writeJson(externalCredentialPath, { access_token: CANARIES.external });

  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new Database(databasePath, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.exec(`
    CREATE TABLE provider_accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      access_token TEXT NOT NULL
    );
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, key_hash TEXT NOT NULL);
    CREATE TABLE usage (id TEXT PRIMARY KEY, tokens INTEGER NOT NULL);
    CREATE TABLE responses (id TEXT PRIMARY KEY, response_json TEXT NOT NULL);
    INSERT INTO provider_accounts VALUES ('base-account', 'codex', '${CANARIES.database}');
    CREATE TABLE provider_account_quota (
      account_id TEXT PRIMARY KEY REFERENCES provider_accounts(id) ON DELETE CASCADE,
      snapshot_json TEXT
    );
    INSERT INTO provider_account_quota VALUES ('base-account', '{}');
    INSERT INTO users VALUES ('base-user', 'base@example.invalid');
    INSERT INTO api_keys VALUES ('base-key', 'hash-preserved');
    INSERT INTO usage VALUES ('base-usage', 42);
    INSERT INTO responses VALUES ('base-response', '{"preserved":true}');
    PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO provider_accounts VALUES ('wal-account', 'supergrok', '${CANARIES.database}');
    INSERT INTO users VALUES ('wal-user', 'wal@example.invalid');
    INSERT INTO usage VALUES ('wal-usage', 84);
  `);
  chmodSync(databasePath, 0o600);

  return {
    root,
    dataDir,
    storageDir,
    legacyConfig,
    legacyEnv,
    decisions,
    databasePath,
    externalCredentialPath,
    db,
  };
}

export function closeFixture(fixture: Fixture): void {
  try {
    fixture.db.close();
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

export function allCanaryValues(): string[] {
  return Object.values(CANARIES);
}
