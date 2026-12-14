import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../cli.ts";
import { atomicWriteFile, unlinkRegularFile, writeJsonAtomic } from "../fs-utils.ts";
import {
  applyMigrationPlanAtomically,
  finalizeMigration,
  inspectStorage,
  prepareMigration,
} from "../migrate.ts";
import { buildMigrationPlan, loadDecisions, scanSources } from "../scanner.ts";
import {
  allCanaryValues,
  CANARIES,
  closeFixture,
  createFixture,
  readJson,
  validDecisions,
  writeJson,
  type Fixture,
} from "./fixtures.ts";

const fixtures: Fixture[] = [];
afterEach(() => {
  while (fixtures.length > 0) closeFixture(fixtures.pop()!);
});

function fixture(): Fixture {
  const created = createFixture();
  fixtures.push(created);
  return created;
}

function prepareOptions(f: Fixture, backupDir = join(f.root, "backup-prepare")) {
  return {
    dataDir: f.dataDir,
    storageDir: f.storageDir,
    legacyConfig: f.legacyConfig,
    legacyEnv: f.legacyEnv,
    backupDir,
    decisions: f.decisions,
    confirm: "API_FIRST_PREPARE",
  };
}

function tableNames(path: string): string[] {
  const db = new Database(path, { readonly: true, create: false });
  try {
    return (
      db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

function scalar(db: Database, sql: string): number {
  return (db.query(sql).get() as { count: number }).count;
}

describe("plan and decisions", () => {
  test("plan is dry-run, redacted, reports split-storage account counts, and writes only null-action templates", () => {
    const f = fixture();
    const mixedPath = join(f.dataDir, "config", "models", "mixed.json");
    const before = readFileSync(mixedPath, "utf8");
    const output = join(f.root, "decision-template.json");
    const logs: string[] = [];
    const errors: string[] = [];
    const code = runCli(
      [
        "plan",
        "--data-dir",
        f.dataDir,
        "--storage-dir",
        f.storageDir,
        "--legacy-config",
        f.legacyConfig,
        "--legacy-env",
        f.legacyEnv,
        "--output",
        output,
      ],
      { log: (line) => logs.push(line), error: (line) => errors.push(line) },
    );
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(readFileSync(mixedPath, "utf8")).toBe(before);
    const rendered = logs.join("\n");
    expect(rendered).toContain("provider_accounts=present count=2");
    expect(rendered).toContain(f.storageDir);
    expect(rendered).toContain("model=mixed");
    expect(rendered).toContain("model=doomed");
    expect(rendered).toContain("fallback=doomed");
    expect(rendered).toContain("Models with zero surviving primary routes: 1");
    for (const canary of allCanaryValues()) expect(rendered).not.toContain(canary);
    const template = readJson(output);
    expect(template.decisions.map((decision) => decision.logical_name).sort()).toEqual([
      "alias",
      "doomed",
      "mixed",
    ]);
    expect(template.decisions.every((decision) => decision.action === null)).toBe(true);
    expect(template.decisions.some((decision) => decision.model_routings !== undefined)).toBe(
      false,
    );
    expect(statSync(output).mode & 0o777).toBe(0o600);

    const inspection = inspectStorage(f.storageDir);
    expect(inspection).toHaveLength(1);
    expect(inspection[0]!.providerAccountsCount).toBe(2);
  });

  test("an unknown/disabled provider that would survive is refused before backup", () => {
    const f = fixture();
    writeJson(join(f.dataDir, "config", "models", "surviving-unknown.json"), {
      logical_name: "surviving-unknown",
      model_routings: [
        { provider: "nvidia", model: "official" },
        { provider: "typo-provider", model: "unknown" },
      ],
      fallback_model_routings: [],
    });
    expect(() => prepareMigration(prepareOptions(f))).toThrow("would survive migration");
    expect(existsSync(join(f.root, "backup-prepare"))).toBe(false);
    expect(existsSync(join(f.dataDir, "config", "providers", "codex.json"))).toBe(true);
  });

  test("decision validation fails closed on missing, unknown, retired, malformed, and invalid keep choices", () => {
    const f = fixture();
    const base = validDecisions();
    const attempt = (decisions: unknown) => {
      writeJson(f.decisions, decisions);
      return () => prepareMigration(prepareOptions(f));
    };
    expect(attempt({ version: 1, decisions: base.decisions.slice(0, 2) })).toThrow(
      "Missing explicit decision",
    );
    expect(
      attempt({
        version: 1,
        decisions: base.decisions.map((decision) =>
          decision.logical_name === "alias"
            ? { ...decision, model_routings: [{ provider: "unknown-official", model: "x" }] }
            : decision,
        ),
      }),
    ).toThrow("unknown/disabled provider");
    expect(
      attempt({
        version: 1,
        decisions: base.decisions.map((decision) =>
          decision.logical_name === "alias"
            ? { ...decision, model_routings: [{ provider: "codex", model: "x" }] }
            : decision,
        ),
      }),
    ).toThrow("retired provider");
    expect(
      attempt({
        version: 1,
        decisions: base.decisions.map((decision) =>
          decision.logical_name === "alias"
            ? {
                ...decision,
                model_routings: [{ provider: "deepseek", model: "x", unknown_route_field: true }],
              }
            : decision,
        ),
      }),
    ).toThrow("Unknown field");
    expect(
      attempt({
        version: 1,
        decisions: base.decisions.map((decision) =>
          decision.logical_name === "doomed"
            ? { logical_name: "doomed", action: "keep" }
            : decision,
        ),
      }),
    ).toThrow("Keep requires");
    expect(
      attempt({
        version: 1,
        decisions: [
          ...base.decisions,
          {
            logical_name: "missing",
            action: "replace",
            model_routings: [{ provider: "deepseek", model: "x" }],
          },
        ],
      }),
    ).toThrow("unknown or unaffected model");
    writeFileSync(f.decisions, "{not-json", { mode: 0o600 });
    expect(() => prepareMigration(prepareOptions(f))).toThrow("Malformed JSON");
    expect(existsSync(join(f.root, "backup-prepare"))).toBe(false);
    expect(existsSync(join(f.dataDir, "config", "providers", "codex.json"))).toBe(true);
  });
});

describe("prepare", () => {
  test("filters/replaces/retires both roots, cleans fallbacks and keys without decryption, and consistently backs up split WAL storage", () => {
    const f = fixture();
    const result = prepareMigration(prepareOptions(f));
    expect(result.changedFiles).toBeGreaterThan(0);
    expect(result.providerFilesRetired).toBe(7);

    for (const root of [join(f.dataDir, "config"), f.legacyConfig]) {
      expect(existsSync(join(root, "providers", "codex.json"))).toBe(false);
      expect(existsSync(join(root, "models", "doomed.json"))).toBe(false);
      const mixed = readJson(join(root, "models", "mixed.json"));
      expect(
        mixed.model_routings.every((route) => !["codex", "supergrok"].includes(route.provider)),
      ).toBe(true);
      expect(mixed.fallback_model_routings).not.toContain("doomed");
      const alias = readJson(join(root, "models", "alias.json"));
      expect(alias.logical_name).toBe("alias");
      expect(alias.model_routings).toEqual([
        { provider: "deepseek", model: "deepseek-chat", timeout_seconds: 45 },
      ]);
      expect(alias.fallback_model_routings ?? []).not.toContain("doomed");
      expect(
        readJson(join(root, "models", "stable.json")).fallback_model_routings ?? [],
      ).not.toContain("doomed");
    }
    expect(existsSync(join(f.dataDir, "config", "providers", "deepseek-web.json"))).toBe(false);
    expect(readJson(join(f.dataDir, "config", "models", "mixed.json")).timeout_seconds).toBe(123);
    expect(readJson(join(f.legacyConfig, "models", "mixed.json")).timeout_seconds).toBe(222);
    expect(readJson(join(f.dataDir, "config", "models", "alias.json")).context_window).toBe(8192);
    expect(existsSync(join(f.dataDir, "config", "providers", "custom-consumer.json"))).toBe(false);
    expect(existsSync(join(f.dataDir, "config", "providers", "nvidia.json"))).toBe(true);
    expect(existsSync(join(f.legacyConfig, "providers", "prism-astra.json"))).toBe(false);

    const settings = readJson(join(f.dataDir, "config", "settings.json")).settings;
    const secrets = readJson(join(f.dataDir, "config", "secrets.json")).secrets;
    for (const key of [
      "CODEX_HOME",
      "KIMI_WORKER_TOKEN",
      "DEEPSEEK_WEB_COOKIE",
      "DSWEB_TOKEN_FILE",
      "CHATGPT_SESSION",
      "OPENCODE_EGRESS_PROXY_1",
    ]) {
      expect(settings[key]).toBeUndefined();
    }
    for (const key of [
      "CODEX_OAUTH_TOKEN",
      "SUPERGROK_REFRESH_TOKEN",
      "PRISM_WORKER_TOKEN",
      "KIMI_WEB_COOKIE",
      "DSWEB_API_KEY",
    ]) {
      expect(secrets[key]).toBeUndefined();
    }
    expect(settings.DEEPSEEK_API_KEY).toBe(CANARIES.deepseek);
    expect(settings.KIMI_API_KEY).toBe(CANARIES.kimi);
    expect(settings.LOG_LEVEL).toBe("DEBUG");
    expect(secrets.DEEPSEEK_API_KEY).toBe(CANARIES.deepseek);
    expect(secrets.KIMI_API_KEY).toBe(CANARIES.kimi);
    expect(secrets.OPENAI_API_KEY).toBe(CANARIES.openai);
    expect(secrets.CLIENT_API_KEY).toBe(CANARIES.openai);
    const legacySettings = readJson(join(f.legacyConfig, "settings.json")).settings;
    expect(legacySettings.CODEX_LEGACY).toBeUndefined();
    expect(legacySettings.KIMI_API_KEY).toBe(CANARIES.kimi);
    const env = readFileSync(f.legacyEnv, "utf8");
    expect(env).not.toContain("CODEX_OAUTH_TOKEN");
    expect(env).not.toContain("SUPERGROK_CLIENT_VERSION");
    expect(env).not.toContain("DSWEB_API_KEY");
    expect(env).toContain("DEEPSEEK_API_KEY=" + CANARIES.deepseek);
    expect(env).toContain("KIMI_API_KEY=" + CANARIES.kimi);
    expect(env).toContain("OPENAI_API_KEY=" + CANARIES.openai);
    expect(env).toContain("# synthetic legacy environment");

    expect(statSync(result.backup.path).mode & 0o777).toBe(0o700);
    expect(
      existsSync(join(result.backup.path, "data-dir", "config", "providers", "codex.json")),
    ).toBe(true);
    expect(
      existsSync(join(result.backup.path, "legacy-config", "providers", "prism-astra.json")),
    ).toBe(true);
    expect(
      existsSync(join(result.backup.path, "data-dir", "config", "models", "doomed.json")),
    ).toBe(true);
    expect(
      statSync(join(result.backup.path, "data-dir", "config", "secrets.json")).mode & 0o777,
    ).toBe(0o600);
    const manifestText = readFileSync(result.backup.manifestPath, "utf8");
    for (const canary of allCanaryValues()) expect(manifestText).not.toContain(canary);
    const manifest = JSON.parse(manifestText);
    expect(manifest.sources.storage_dir).toBe(f.storageDir);
    expect(manifest.counts.sqlite_files).toBe(1);
    expect(existsSync(join(result.backup.path, "data-dir", "responses", "archive.json"))).toBe(
      true,
    );
    const backupDbPath = join(
      result.backup.path,
      "storage-dir",
      "operational",
      "model-proxy.sqlite",
    );
    expect(existsSync(backupDbPath)).toBe(true);
    const backupDb = new Database(backupDbPath, { readonly: true, create: false });
    try {
      expect(scalar(backupDb, "SELECT COUNT(*) AS count FROM provider_accounts")).toBe(2);
      expect(scalar(backupDb, "SELECT COUNT(*) AS count FROM users")).toBe(2);
      expect(scalar(backupDb, "SELECT COUNT(*) AS count FROM api_keys")).toBe(1);
      expect(scalar(backupDb, "SELECT COUNT(*) AS count FROM usage")).toBe(2);
      expect(scalar(backupDb, "SELECT COUNT(*) AS count FROM responses")).toBe(1);
      expect(backupDb.query("SELECT integrity_check FROM pragma_integrity_check()").get()).toEqual({
        integrity_check: "ok",
      });
    } finally {
      backupDb.close();
    }
    // Prepare must not drop or mutate provider_accounts in the source.
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM provider_accounts")).toBe(2);
    expect(tableNames(f.databasePath)).toContain("provider_accounts");
  });

  test("repeating prepare with a fresh backup is an idempotent no-op", () => {
    const f = fixture();
    prepareMigration(prepareOptions(f));
    const mixedPath = join(f.dataDir, "config", "models", "mixed.json");
    const before = readFileSync(mixedPath, "utf8");
    const second = prepareMigration(prepareOptions(f, join(f.root, "backup-prepare-2")));
    expect(second.changedFiles).toBe(0);
    expect(second.providerFilesRetired).toBe(0);
    expect(second.plan.counts.fallbacksRemoved).toBe(0);
    expect(second.plan.counts.envKeysRemoved).toBe(0);
    expect(readFileSync(mixedPath, "utf8")).toBe(before);
    expect(existsSync(second.backup.manifestPath)).toBe(true);
  });

  test("malformed source JSON and malformed SQLite fail before source mutation", () => {
    const f = fixture();
    const providerPath = join(f.dataDir, "config", "providers", "codex.json");
    const before = readFileSync(providerPath, "utf8");
    writeFileSync(join(f.dataDir, "config", "models", "broken.json"), "{broken", { mode: 0o600 });
    expect(() => prepareMigration(prepareOptions(f))).toThrow("Malformed JSON");
    expect(readFileSync(providerPath, "utf8")).toBe(before);
    expect(existsSync(join(f.root, "backup-prepare"))).toBe(false);
  });

  test("dangerous backup overlap is refused without changes", () => {
    const f = fixture();
    const providerPath = join(f.dataDir, "config", "providers", "codex.json");
    expect(() => prepareMigration(prepareOptions(f, join(f.dataDir, "new-backup")))).toThrow(
      "overlap dangerously",
    );
    expect(existsSync(providerPath)).toBe(true);
  });

  test("a late apply failure restores changed files, deleted providers, and the legacy env", () => {
    const f = fixture();
    const snapshot = scanSources({
      dataDir: f.dataDir,
      storageDir: f.storageDir,
      legacyConfig: f.legacyConfig,
      legacyEnv: f.legacyEnv,
    });
    const plan = buildMigrationPlan(snapshot, loadDecisions(f.decisions, snapshot));
    expect(plan.writes.length).toBeGreaterThan(0);
    expect(plan.deletes.length).toBeGreaterThan(0);
    expect(plan.envText).not.toBe(snapshot.env!.text);

    const paths = new Set([
      ...plan.deletes,
      ...plan.writes.map((write) => write.path),
      f.legacyEnv,
    ]);
    const originals = new Map([...paths].map((path) => [path, readFileSync(path)]));
    expect(() =>
      applyMigrationPlanAtomically(plan, {
        writeJson: writeJsonAtomic,
        deleteFile: unlinkRegularFile,
        writeText() {
          throw new Error("injected late apply failure; details must be suppressed");
        },
      }),
    ).toThrow("rollback completed");

    for (const [path, original] of originals) {
      expect(readFileSync(path)).toEqual(original);
    }
  });
});

describe("file permission preservation", () => {
  test("rewritten configs and .env keep their original mode, including on rollback", () => {
    for (const fail of [false, true]) {
      const f = fixture();
      const snapshot = scanSources({
        dataDir: f.dataDir,
        storageDir: f.storageDir,
        legacyConfig: f.legacyConfig,
        legacyEnv: f.legacyEnv,
      });
      const plan = buildMigrationPlan(snapshot, loadDecisions(f.decisions, snapshot));
      const rewritten = plan.writes.find((write) => existsSync(write.path))!.path;
      chmodSync(rewritten, 0o644);
      chmodSync(f.legacyEnv, 0o640);
      const apply = () =>
        applyMigrationPlanAtomically(
          plan,
          fail
            ? {
                writeJson: writeJsonAtomic,
                deleteFile: unlinkRegularFile,
                writeText(path, text, mode) {
                  atomicWriteFile(path, text, mode);
                  throw new Error("injected failure after .env write");
                },
              }
            : undefined,
        );
      if (fail) expect(apply).toThrow("rollback completed");
      else apply();
      expect(statSync(rewritten).mode & 0o777).toBe(0o644);
      expect(statSync(f.legacyEnv).mode & 0o777).toBe(0o640);
    }
  });
});

describe("confirmation gates and finalize", () => {
  test("prepare and finalize require their distinct literal confirmations", () => {
    const f = fixture();
    expect(() => prepareMigration({ ...prepareOptions(f), confirm: "API_FIRST_FINALIZE" })).toThrow(
      "literal --confirm API_FIRST_PREPARE",
    );
    expect(existsSync(join(f.root, "backup-prepare"))).toBe(false);
    expect(() =>
      finalizeMigration({
        dataDir: f.dataDir,
        storageDir: f.storageDir,
        backupDir: join(f.root, "backup-finalize"),
        confirm: "API_FIRST_PREPARE",
      }),
    ).toThrow("literal --confirm API_FIRST_FINALIZE");
    expect(existsSync(join(f.root, "backup-finalize"))).toBe(false);
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM provider_accounts")).toBe(2);

    const errors: string[] = [];
    const code = runCli(
      [
        "prepare",
        "--data-dir",
        f.dataDir,
        "--backup-dir",
        join(f.root, "never"),
        "--decisions",
        f.decisions,
        "--confirm",
        "API_FIRST_PREPARE",
      ],
      { log: () => {}, error: (line) => errors.push(line) },
    );
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("Missing required --storage-dir");
  });

  test("finalize refuses an unprepared config before backup or account deletion", () => {
    const f = fixture();
    const backupDir = join(f.root, "backup-finalize-unprepared");
    expect(() =>
      finalizeMigration({
        dataDir: f.dataDir,
        storageDir: f.storageDir,
        backupDir,
        confirm: "API_FIRST_FINALIZE",
      }),
    ).toThrow("requires a successfully prepared API-first data config");
    expect(existsSync(backupDir)).toBe(false);
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM provider_accounts")).toBe(2);
    expect(existsSync(join(f.dataDir, "config", "providers", "deepseek-web.json"))).toBe(true);
  });

  test("finalize makes a fresh consistent backup, drops only provider_accounts, preserves split data, and repeats safely", () => {
    const f = fixture();
    prepareMigration(prepareOptions(f));
    const beforeTables = tableNames(f.databasePath);
    const result = finalizeMigration({
      dataDir: f.dataDir,
      storageDir: f.storageDir,
      backupDir: join(f.root, "backup-finalize"),
      confirm: "API_FIRST_FINALIZE",
    });
    expect(result.databases).toHaveLength(1);
    expect(result.databases[0]!.dropped).toBe(true);
    const afterTables = tableNames(f.databasePath);
    expect(beforeTables).toContain("provider_account_quota");
    expect(afterTables).toEqual(
      beforeTables.filter(
        (name) => name !== "provider_accounts" && name !== "provider_account_quota",
      ),
    );
    expect(afterTables).not.toContain("provider_accounts");
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM users")).toBe(2);
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM api_keys")).toBe(1);
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM usage")).toBe(2);
    expect(scalar(f.db, "SELECT COUNT(*) AS count FROM responses")).toBe(1);
    const backupDbPath = join(
      result.backup.path,
      "storage-dir",
      "operational",
      "model-proxy.sqlite",
    );
    const backup = new Database(backupDbPath, { readonly: true, create: false });
    try {
      expect(scalar(backup, "SELECT COUNT(*) AS count FROM provider_accounts")).toBe(2);
      expect(scalar(backup, "SELECT COUNT(*) AS count FROM users")).toBe(2);
      expect(scalar(backup, "SELECT COUNT(*) AS count FROM usage")).toBe(2);
    } finally {
      backup.close();
    }
    expect(JSON.parse(readFileSync(f.externalCredentialPath, "utf8")).access_token).toBe(
      CANARIES.external,
    );

    const second = finalizeMigration({
      dataDir: f.dataDir,
      storageDir: f.storageDir,
      backupDir: join(f.root, "backup-finalize-2"),
      confirm: "API_FIRST_FINALIZE",
    });
    expect(second.databases[0]!.dropped).toBe(false);
    expect(tableNames(f.databasePath)).toEqual(afterTables);
  });

  test("invalid SQLite is rejected before config changes or a backup", () => {
    const f = fixture();
    writeFileSync(join(f.storageDir, "broken.sqlite"), "not a sqlite database", { mode: 0o600 });
    const providerPath = join(f.dataDir, "config", "providers", "codex.json");
    expect(() => prepareMigration(prepareOptions(f))).toThrow("Malformed SQLite header");
    expect(existsSync(providerPath)).toBe(true);
    expect(existsSync(join(f.root, "backup-prepare"))).toBe(false);
  });
});
