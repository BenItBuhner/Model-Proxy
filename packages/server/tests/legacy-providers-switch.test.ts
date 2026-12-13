import { afterEach, describe, expect, test } from "bun:test";

import { legacyProvidersEnabled } from "../src/providers/legacy.ts";

const KEY = "MODEL_PROXY_LEGACY_PROVIDERS";
const original = process.env[KEY];

afterEach(() => {
  if (original === undefined) delete process.env[KEY];
  else process.env[KEY] = original;
});

describe("MODEL_PROXY_LEGACY_PROVIDERS", () => {
  test("defaults to enabled so existing deployments keep working", () => {
    delete process.env[KEY];
    expect(legacyProvidersEnabled()).toBe(true);
    process.env[KEY] = "";
    expect(legacyProvidersEnabled()).toBe(true);
  });

  test.each(["0", "off", "false", "no", "disabled", " OFF "])(
    "%p disables legacy transports",
    (v) => {
      process.env[KEY] = v;
      expect(legacyProvidersEnabled()).toBe(false);
    },
  );

  test.each(["1", "on", "true"])("%p keeps legacy transports enabled", (v) => {
    process.env[KEY] = v;
    expect(legacyProvidersEnabled()).toBe(true);
  });
});
