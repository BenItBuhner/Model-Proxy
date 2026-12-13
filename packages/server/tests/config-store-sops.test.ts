import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isSopsDocument,
  readConfigValues,
  resetConfigCacheForTests,
  upsertConfigValues,
} from "../src/config/config-store.ts";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";

function has(bin: string): boolean {
  try {
    execFileSync(bin, ["--help"], { stdio: "ignore" });
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ENOENT";
  }
}

describe("config-store SOPS support", () => {
  let dir: string;
  const touched = [
    "MODEL_PROXY_SECRETS_SOPS",
    "SOPS_AGE_KEY_FILE",
    "MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY",
    "TEST_ONLY_WRITE_KEY",
  ] as const;
  const saved = Object.fromEntries(touched.map((k) => [k, process.env[k]]));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mp-sops-"));
    setPrimaryConfigDirForTests(dir);
    resetConfigCacheForTests();
  });
  afterEach(() => {
    for (const k of touched) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    setPrimaryConfigDirForTests(undefined);
    resetConfigCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  test("detects SOPS documents", () => {
    expect(isSopsDocument({ version: 1, secrets: {}, sops: { age: [] } })).toBe(true);
    expect(isSopsDocument({ version: 1, secrets: {} })).toBe(false);
    expect(isSopsDocument(null)).toBe(false);
  });

  test("required mode refuses a plain secrets.json", () => {
    writeFileSync(
      join(dir, "secrets.json"),
      JSON.stringify({ version: 1, secrets: { A_KEY: "x" } }),
    );
    process.env["MODEL_PROXY_SECRETS_SOPS"] = "required";
    expect(() => readConfigValues()).toThrow(/not SOPS-encrypted/);
  });

  test("plain secrets.json still loads when SOPS is not required", () => {
    writeFileSync(
      join(dir, "secrets.json"),
      JSON.stringify({ version: 1, secrets: { TEST_ONLY_KEY: "plain-value" } }),
    );
    delete process.env["MODEL_PROXY_SECRETS_SOPS"];
    expect(readConfigValues()["TEST_ONLY_KEY"]).toBe("plain-value");
  });

  const canRoundTrip = has("sops") && has("age-keygen");
  test.skipIf(!canRoundTrip)("decrypts a SOPS file with the age key and fails without it", () => {
    const keyFile = join(dir, "age.txt");
    execFileSync("age-keygen", ["-o", keyFile], { stdio: "ignore" });
    const recipient = execFileSync("age-keygen", ["-y", keyFile], { encoding: "utf8" }).trim();
    const plain = join(dir, "plain.json");
    writeFileSync(plain, JSON.stringify({ version: 1, secrets: { TEST_ONLY_KEY: "round-trip" } }));
    const enc = execFileSync(
      "sops",
      [
        "--disable-version-check",
        "--encrypt",
        "--age",
        recipient,
        "--input-type",
        "json",
        "--output-type",
        "json",
        plain,
      ],
      { encoding: "utf8" },
    );
    rmSync(plain);
    writeFileSync(join(dir, "secrets.json"), enc);
    expect(readFileSync(join(dir, "secrets.json"), "utf8")).not.toContain("round-trip");

    process.env["SOPS_AGE_KEY_FILE"] = join(dir, "missing.txt");
    expect(() => readConfigValues()).toThrow(/failed to decrypt/);

    resetConfigCacheForTests();
    process.env["SOPS_AGE_KEY_FILE"] = keyFile;
    expect(readConfigValues()["TEST_ONLY_KEY"]).toBe("round-trip");

    // Writes keep the file SOPS-encrypted for the same recipient.
    process.env["MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY"] = "test-only-passphrase";
    upsertConfigValues({ TEST_ONLY_WRITE_KEY: "written-value" });
    const onDisk = readFileSync(join(dir, "secrets.json"), "utf8");
    expect(isSopsDocument(JSON.parse(onDisk))).toBe(true);
    expect(onDisk).not.toContain("written-value");
    expect(onDisk).toContain(recipient);
    resetConfigCacheForTests();
    const values = readConfigValues();
    expect(values["TEST_ONLY_WRITE_KEY"]).toBe("written-value");
    expect(values["TEST_ONLY_KEY"]).toBe("round-trip");
  });
});
