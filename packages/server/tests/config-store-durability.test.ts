import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  hydrateProcessEnv,
  readConfigValues,
  replaceConfigValues,
  resetConfigCacheForTests,
  upsertConfigValues,
} from "../src/config/config-store.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { rmWithRetry } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "mp-config-store-durability-"));
const configDir = join(root, "config");
const originalEncryptionKey = process.env.MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY;
const touchedEnvKeys = new Set<string>();

function rememberEnv(key: string): void {
  touchedEnvKeys.add(key);
}

beforeEach(() => {
  rmWithRetry(root, { recursive: true, force: true });
  mkdirSync(configDir, { recursive: true });
  setPrimaryConfigDirForTests(configDir);
  setStorageRootForTests(join(root, "storage"));
  process.env.MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY = "11".repeat(32);
  resetConfigCacheForTests();
});

afterEach(() => {
  resetConfigCacheForTests();
  setPrimaryConfigDirForTests(undefined);
  setStorageRootForTests(undefined);
  for (const key of touchedEnvKeys) delete process.env[key];
  touchedEnvKeys.clear();
});

afterAll(() => {
  if (originalEncryptionKey === undefined) delete process.env.MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY = originalEncryptionKey;
  rmWithRetry(root, { recursive: true, force: true });
});

describe("config store durability", () => {
  test("operator environment values survive UI replacement, update, and deletion", () => {
    const key = "MP_CONFIG_OPERATOR_PRECEDENCE";
    rememberEnv(key);
    process.env[key] = "operator-value";
    hydrateProcessEnv();

    replaceConfigValues([{ key, value: "ui-value" }]);
    expect(process.env[key]).toBe("operator-value");
    hydrateProcessEnv();
    expect(process.env[key]).toBe("operator-value");

    upsertConfigValues({ [key]: "new-ui-value" });
    expect(process.env[key]).toBe("operator-value");

    upsertConfigValues({ [key]: "" });
    expect(process.env[key]).toBe("operator-value");

    replaceConfigValues([]);
    expect(process.env[key]).toBe("operator-value");
    expect(readConfigValues()[key]).toBeUndefined();
  });

  test("keepFrom carries a stored secret over without the client ever seeing it", () => {
    const key = "MP_KEEPFROM_API_KEY";
    const renamed = "MP_KEEPFROM_RENAMED_API_KEY";
    rememberEnv(key);
    rememberEnv(renamed);
    replaceConfigValues([{ key, value: "real-secret-value" }]);

    const result = replaceConfigValues([
      { key, keepFrom: key },
      { key: renamed, keepFrom: key },
      { key: "MP_KEEPFROM_MISSING", keepFrom: "MP_NOT_STORED" },
    ]);
    expect(result.skipped).toEqual(["MP_KEEPFROM_MISSING"]);
    expect(readConfigValues()[key]).toBe("real-secret-value");
    expect(readConfigValues()[renamed]).toBe("real-secret-value");

    replaceConfigValues([]);
  });

  test("an external override of a previously managed value becomes authoritative", () => {
    const key = "MP_CONFIG_EXTERNAL_OVERRIDE";
    rememberEnv(key);
    replaceConfigValues([{ key, value: "stored-value" }]);
    expect(process.env[key]).toBe("stored-value");

    process.env[key] = "external-value";
    replaceConfigValues([{ key, value: "replacement-value" }]);
    expect(process.env[key]).toBe("external-value");

    replaceConfigValues([]);
    expect(process.env[key]).toBe("external-value");
  });

  test("malformed JSON fails closed and cannot be overwritten as an empty store", () => {
    const path = join(configDir, "settings.json");
    writeFileSync(path, "{not-json", "utf8");

    expect(() => readConfigValues()).toThrow(/Cannot read config store file/);
    expect(() => replaceConfigValues([{ key: "MP_CONFIG_SHOULD_NOT_WRITE", value: "x" }])).toThrow(
      /Cannot read config store file/,
    );
    expect(readFileSync(path, "utf8")).toBe("{not-json");
    expect(readdirSync(configDir)).toEqual(["settings.json"]);
  });

  test("malformed secrets JSON also fails closed", () => {
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ version: 1, settings: {} }),
      "utf8",
    );
    writeFileSync(join(configDir, "secrets.json"), "[]", "utf8");
    expect(() => readConfigValues()).toThrow(/Invalid secrets config store shape/);
  });

  test("writes are complete files with owner-only permissions and no temporary litter", () => {
    const setting = "MP_CONFIG_ATOMIC_SETTING";
    const secret = "MP_CONFIG_ATOMIC_KEY";
    rememberEnv(setting);
    rememberEnv(secret);

    replaceConfigValues([
      { key: setting, value: "plain" },
      { key: secret, value: "secret" },
    ]);

    expect(readConfigValues()).toMatchObject({ [setting]: "plain", [secret]: "secret" });
    for (const name of ["settings.json", "secrets.json"]) {
      expect(statSync(join(configDir, name)).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(configDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"))).toEqual({
      version: 1,
      settings: { [setting]: "plain" },
    });
  });
});
