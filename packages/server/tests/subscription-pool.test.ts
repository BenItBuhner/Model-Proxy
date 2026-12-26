import { rmWithRetry } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  benchAccount,
  bindSession,
  clearAccountCooldown,
  observeResponseHeaders,
  observeUpstreamError,
  orderPool,
  recordSnapshot,
  resetPoolStateForTests,
  unavailability,
} from "../src/accounts/pool.ts";
import {
  classifyQuotaError,
  epochMs,
  governingWindows,
  normalizeSnapshot,
  parseClaudeProfilePlan,
  parseClaudeQuotaHeaders,
  parseClaudeUsagePayload,
  parseCodexQuotaHeaders,
  parseCodexUsagePayload,
  parseWindowName,
  planLabel,
  type QuotaSnapshot,
} from "../src/accounts/quota.ts";
import { deriveSessionKey, isClaudeCodeClient } from "../src/accounts/session-key.ts";
import { pollAccountUsage } from "../src/accounts/usage-poller.ts";
import { createAccount, getAccount } from "../src/storage/account-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-sub-pool-${process.pid}-${Date.now()}`);
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const HOUR = 3_600_000;

beforeEach(() => {
  setStorageRootForTests(root);
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
  resetPoolStateForTests();
});

afterEach(() => {
  resetPoolStateForTests();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

function account(id: string, extra: { priority?: number } = {}) {
  return { id, priority: extra.priority ?? 0 };
}

function snapshot(
  windows: Array<{ id: string; used: number; resetInHours?: number; scope?: string }>,
  observedAtMs = NOW,
): QuotaSnapshot {
  return {
    windows: windows.map((w) => ({
      id: w.id,
      label: w.id,
      scope: w.scope,
      usedPercent: w.used,
      resetsAtMs: w.resetInHours !== undefined ? NOW + w.resetInHours * HOUR : undefined,
      windowMinutes: w.id === "5h" ? 300 : 10080,
      rejected: false,
    })),
    plan: undefined,
    limitReached: false,
    observedAtMs,
    source: "headers" as const,
  };
}

describe("quota parsing", () => {
  test("epochMs accepts seconds, ms and ISO, and rejects implausible values", () => {
    const inOneHour = NOW + HOUR;
    expect(epochMs(String(inOneHour / 1000), NOW)).toBe(inOneHour);
    expect(epochMs(inOneHour, NOW)).toBe(inOneHour);
    expect(epochMs(new Date(inOneHour).toISOString(), NOW)).toBe(inOneHour);
    expect(epochMs(NOW - 3 * 24 * HOUR, NOW)).toBeUndefined();
    expect(epochMs(NOW + 40 * 24 * HOUR, NOW)).toBeUndefined();
    expect(epochMs("0", NOW)).toBeUndefined();
  });

  test("Codex response headers become 5h and weekly windows", () => {
    const snap = parseCodexQuotaHeaders(
      {
        "x-codex-primary-used-percent": "42.5",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-after-seconds": "600",
        "x-codex-secondary-used-percent": "100",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-reset-at": String((NOW + 2 * HOUR) / 1000),
        "x-codex-plan-type": "plus",
      },
      NOW,
    );
    expect(snap?.plan).toBe("plus");
    expect(snap?.limitReached).toBe(true);
    expect(snap?.windows).toEqual([
      {
        id: "5h",
        label: "5-hour",
        scope: undefined,
        usedPercent: 42.5,
        resetsAtMs: NOW + 600_000,
        windowMinutes: 300,
        rejected: false,
      },
      {
        id: "7d",
        label: "weekly",
        scope: undefined,
        usedPercent: 100,
        resetsAtMs: NOW + 2 * HOUR,
        windowMinutes: 10080,
        rejected: true,
      },
    ]);
    expect(parseCodexQuotaHeaders({ "content-type": "application/json" }, NOW)).toBeUndefined();
  });

  test("the Codex usage endpoint payload parses as a poll", () => {
    const snap = parseCodexUsagePayload(
      {
        plan_type: "pro",
        rate_limit: {
          primary_window: {
            used_percent: 10,
            limit_window_seconds: 18000,
            reset_at: (NOW + HOUR) / 1000,
          },
          secondary_window: {
            used_percent: 55,
            limit_window_seconds: 604800,
            reset_after_seconds: 7200,
          },
        },
      },
      NOW,
    );
    expect(snap?.source).toBe("poll");
    expect(snap?.plan).toBe("pro");
    expect(snap?.windows.map((w) => [w.id, w.usedPercent, w.resetsAtMs])).toEqual([
      ["5h", 10, NOW + HOUR],
      ["7d", 55, NOW + 2 * HOUR],
    ]);
    expect(parseCodexUsagePayload({ nope: true }, NOW)).toBeUndefined();
  });

  test("Claude unified headers use 0–1 utilization", () => {
    const snap = parseClaudeQuotaHeaders(
      {
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.25",
        "anthropic-ratelimit-unified-5h-reset": String((NOW + HOUR) / 1000),
        "anthropic-ratelimit-unified-7d-utilization": "0.9",
        "anthropic-ratelimit-unified-7d-status": "allowed_warning",
      },
      NOW,
    );
    expect(snap?.limitReached).toBe(false);
    expect(snap?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 25],
      ["7d", 90],
    ]);
  });

  test("usage-limit errors are told apart from transient rate limits", () => {
    const codex = classifyQuotaError(
      "codex",
      429,
      undefined,
      JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: 900 } }),
      NOW,
    );
    expect(codex).toEqual({
      resetAtMs: NOW + 900_000,
      reason: "usage_limit_reached",
      scope: "account",
    });
    expect(
      classifyQuotaError("codex", 429, undefined, '{"error":{"type":"rate_limit_exceeded"}}', NOW),
    ).toBeUndefined();
    expect(
      classifyQuotaError("codex", 500, undefined, '{"error":{"type":"usage_limit_reached"}}', NOW),
    ).toBeUndefined();

    const claudeModel = classifyQuotaError(
      "claude",
      429,
      {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
        "anthropic-ratelimit-unified-reset": String((NOW + 3 * HOUR) / 1000),
      },
      undefined,
      NOW,
    );
    expect(claudeModel).toEqual({
      resetAtMs: NOW + 3 * HOUR,
      reason: "claude_seven_day_opus_limit",
      scope: "model",
    });

    // Paid overage absorbs the rejection: not a subscription limit.
    expect(
      classifyQuotaError(
        "claude",
        429,
        {
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-overage-status": "allowed",
        },
        undefined,
        NOW,
      ),
    ).toBeUndefined();
  });
});

describe("adaptive window and plan discovery", () => {
  test("window names parse in compact and spelled-out forms, with scopes", () => {
    expect(parseWindowName("5h")).toEqual({ minutes: 300, scope: undefined });
    expect(parseWindowName("7d_fable")).toEqual({ minutes: 10080, scope: "fable" });
    expect(parseWindowName("seven_day")).toEqual({ minutes: 10080, scope: undefined });
    expect(parseWindowName("seven_day_fable")).toEqual({ minutes: 10080, scope: "fable" });
    expect(parseWindowName("five_hour")).toEqual({ minutes: 300, scope: undefined });
    expect(parseWindowName("overage")).toBeUndefined();
    expect(parseWindowName("grace_status")).toBeUndefined();
  });

  test("Claude headers: only the bars the plan reports, per-model bars scoped", () => {
    // A plan with no 5-hour bar and a separate Fable weekly bar.
    const snap = parseClaudeQuotaHeaders(
      new Headers({
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-7d-utilization": "0.4",
        "anthropic-ratelimit-unified-7d-reset": String((NOW + 50 * HOUR) / 1000),
        "anthropic-ratelimit-unified-7d_fable-utilization": "0.97",
        "anthropic-ratelimit-unified-7d_fable-reset": String((NOW + 20 * HOUR) / 1000),
        "anthropic-ratelimit-unified-overage-status": "rejected",
        "anthropic-ratelimit-unified-grace-7d-utilization": "0",
      }),
      NOW,
    )!;
    expect(snap.windows.map((w) => [w.id, w.label, w.scope, w.usedPercent])).toEqual([
      ["7d", "weekly", undefined, 40],
      ["7d_fable", "weekly · fable", "fable", 97],
    ]);
    // Opus is not capped separately: only the account-wide bar governs it.
    expect(governingWindows(snap, "claude-opus-5-5").map((w) => w.id)).toEqual(["7d"]);
    expect(governingWindows(snap, "claude-fable-5-2").map((w) => w.id)).toEqual(["7d", "7d_fable"]);
  });

  test("a spent per-model bar benches that model only, and not the account", () => {
    const headers = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "7d_fable",
      "anthropic-ratelimit-unified-7d_fable-status": "rejected",
      "anthropic-ratelimit-unified-7d_fable-utilization": "1",
      "anthropic-ratelimit-unified-7d_fable-reset": String((NOW + 6 * HOUR) / 1000),
      "anthropic-ratelimit-unified-7d-utilization": "0.3",
    };
    expect(parseClaudeQuotaHeaders(headers, NOW)?.limitReached).toBe(false);
    expect(classifyQuotaError("claude", 429, headers, undefined, NOW)).toEqual({
      resetAtMs: NOW + 6 * HOUR,
      reason: "claude_7d_fable_limit",
      scope: "model",
    });
    recordSnapshot("fab", parseClaudeQuotaHeaders(headers, NOW)!);
    expect(unavailability("fab", "claude-fable-5-2", NOW)?.reason).toContain("7d_fable");
    expect(unavailability("fab", "claude-opus-5-5", NOW)).toBeUndefined();
  });

  test("the Claude usage endpoint: every non-null window, plan from the profile", () => {
    const snap = parseClaudeUsagePayload(
      {
        five_hour: null,
        seven_day: { utilization: 12, resets_at: new Date(NOW + 30 * HOUR).toISOString() },
        seven_day_opus: null,
        seven_day_fable: { utilization: 64, resets_at: new Date(NOW + 9 * HOUR).toISOString() },
        extra_usage: { is_enabled: false },
      },
      NOW,
    )!;
    expect(snap.source).toBe("poll");
    expect(snap.windows.map((w) => [w.id, w.scope, w.usedPercent])).toEqual([
      ["7d", undefined, 12],
      ["7d_fable", "fable", 64],
    ]);
    expect(
      parseClaudeProfilePlan({ organization: { rate_limit_tier: "default_claude_ultra" } }),
    ).toBe("default_claude_ultra");
    expect(parseClaudeProfilePlan({ organization: { organization_type: "claude_max" } })).toBe(
      "claude_max",
    );
    expect(parseClaudeProfilePlan({})).toBeUndefined();
  });

  test("Codex additional limits (headers and usage payload) are scoped to their model", () => {
    const headers = new Headers({
      "x-codex-primary-used-percent": "20",
      "x-codex-primary-window-minutes": "300",
      "x-codex-bengalfox-primary-used-percent": "100",
      "x-codex-bengalfox-primary-window-minutes": "10080",
      "x-codex-bengalfox-limit-name": "GPT-5.3-Codex-Spark",
      "x-codex-plan-type": "prolite",
    });
    const snap = parseCodexQuotaHeaders(headers, NOW)!;
    expect(snap.plan).toBe("prolite");
    // A spent per-model limit does not mark the whole account as limited.
    expect(snap.limitReached).toBe(false);
    expect(snap.windows.map((w) => [w.id, w.scope])).toEqual([
      ["5h", undefined],
      ["codex_bengalfox:7d", "GPT-5.3-Codex-Spark"],
    ]);
    expect(governingWindows(snap, "gpt-5.3-codex-spark").length).toBe(2);
    expect(governingWindows(snap, "gpt-5.5").length).toBe(1);

    const polled = parseCodexUsagePayload(
      {
        plan_type: "promax",
        rate_limit: {
          primary_window: { used_percent: 5, limit_window_seconds: 604800 },
        },
        additional_rate_limits: [
          {
            limit_name: "GPT-5.3-Codex-Spark",
            metered_feature: "codex_bengalfox",
            rate_limit: { primary_window: { used_percent: 33, limit_window_seconds: 18000 } },
          },
        ],
      },
      NOW,
    )!;
    expect(polled.windows.map((w) => [w.id, w.label])).toEqual([
      ["7d", "weekly"],
      ["codex_bengalfox:5h", "5-hour · GPT 5.3 Codex Spark"],
    ]);
  });

  test("polling a Claude account reads its windows and detected plan", async () => {
    const acct = createAccount({
      provider: "claude-subscription",
      kind: "token",
      label: "claude",
      accessToken: `sk-ant-oat01-${"p".repeat(30)}`,
      metadata: { family: "claude" },
    });
    const seen: string[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push(url);
      expect(new Headers(init?.headers).get("anthropic-beta")).toContain("oauth-2025-04-20");
      if (url.endsWith("/api/oauth/usage")) {
        return Response.json({
          five_hour: null,
          seven_day: { utilization: 41, resets_at: new Date(Date.now() + 9 * HOUR).toISOString() },
          seven_day_fable: { utilization: 88, resets_at: null },
        });
      }
      return Response.json({ organization: { rate_limit_tier: "default_claude_ultra" } });
    }) as typeof fetch;
    const snap = await pollAccountUsage(acct, fetcher);
    expect(seen.map((u) => new URL(u).pathname)).toEqual([
      "/api/oauth/usage",
      "/api/oauth/profile",
    ]);
    expect(snap?.plan).toBe("default_claude_ultra");
    expect(snap?.windows.map((w) => w.id)).toEqual(["7d", "7d_fable"]);
    expect(getAccount(acct.id)?.plan).toBe("default_claude_ultra");

    // A token without the usage scope: no reading, no error.
    const denied = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    expect(await pollAccountUsage(acct, denied)).toBeUndefined();
  });

  test("plan ids display as the upstream names them", () => {
    expect(planLabel("default_claude_max_5x")).toBe("Max 5x");
    expect(planLabel("default_claude_ultra")).toBe("Ultra");
    expect(planLabel("claude_pro")).toBe("Pro");
    expect(planLabel("prolite")).toBe("Pro Lite");
    expect(planLabel("promax")).toBe("Pro Max");
    expect(planLabel("plus")).toBe("Plus");
    expect(planLabel("some_future_plan")).toBe("Some Future Plan");
    expect(planLabel(undefined)).toBeUndefined();
  });

  test("snapshots persisted by older builds gain labels and scopes", () => {
    const old = {
      windows: [
        { id: "7d", usedPercent: 1, resetsAtMs: undefined, windowMinutes: 10080, rejected: false },
        {
          id: "7d_opus",
          usedPercent: 100,
          resetsAtMs: undefined,
          windowMinutes: 10080,
          rejected: true,
        },
      ],
      plan: undefined,
      limitReached: false,
      observedAtMs: NOW,
      source: "headers",
    } as unknown as QuotaSnapshot;
    const normalized = normalizeSnapshot(old);
    expect(normalized.windows.map((w) => [w.label, w.scope])).toEqual([
      ["weekly", undefined],
      ["weekly · opus", "opus"],
    ]);
  });
});

describe("pool scheduling", () => {
  test("soonest weekly reset goes first, unknown readings before that", () => {
    recordSnapshot(
      "late",
      snapshot([
        { id: "5h", used: 0 },
        { id: "7d", used: 10, resetInHours: 100 },
      ]),
    );
    recordSnapshot(
      "soon",
      snapshot([
        { id: "5h", used: 0 },
        { id: "7d", used: 60, resetInHours: 5 },
      ]),
    );
    const ordered = orderPool([account("late"), account("soon"), account("unknown")], {
      model: "gpt-5",
      sessionKey: undefined,
      nowMs: NOW,
    });
    expect(ordered.map((a) => a.id)).toEqual(["unknown", "soon", "late"]);
  });

  test("priority tiers beat everything; low headroom drops to the back", () => {
    recordSnapshot(
      "tight",
      snapshot([
        { id: "5h", used: 95 },
        { id: "7d", used: 0, resetInHours: 1 },
      ]),
    );
    recordSnapshot(
      "roomy",
      snapshot([
        { id: "5h", used: 10 },
        { id: "7d", used: 0, resetInHours: 50 },
      ]),
    );
    recordSnapshot(
      "vip",
      snapshot([
        { id: "5h", used: 10 },
        { id: "7d", used: 0, resetInHours: 90 },
      ]),
    );
    const ordered = orderPool(
      [account("tight"), account("roomy"), account("vip", { priority: 1 })],
      {
        model: undefined,
        sessionKey: undefined,
        nowMs: NOW,
      },
    );
    expect(ordered.map((a) => a.id)).toEqual(["vip", "roomy", "tight"]);
  });

  test("a session stays on its account while that account has headroom", () => {
    recordSnapshot(
      "a",
      snapshot([
        { id: "5h", used: 0 },
        { id: "7d", used: 0, resetInHours: 1 },
      ]),
    );
    recordSnapshot(
      "b",
      snapshot([
        { id: "5h", used: 0 },
        { id: "7d", used: 0, resetInHours: 9 },
      ]),
    );
    bindSession("s1", "b", NOW);
    const opts = { model: undefined, sessionKey: "s1", nowMs: NOW };
    expect(orderPool([account("a"), account("b")], opts).map((a) => a.id)).toEqual(["b", "a"]);
    recordSnapshot(
      "b",
      snapshot([
        { id: "5h", used: 99.9 },
        { id: "7d", used: 0, resetInHours: 9 },
      ]),
    );
    expect(orderPool([account("a"), account("b")], opts).map((a) => a.id)).toEqual(["a", "b"]);
    // Bindings expire.
    expect(
      orderPool([account("a"), account("b")], { ...opts, nowMs: NOW + 2 * HOUR }).map(
        (a) => a.id,
      )[0],
    ).toBe("a");
  });

  test("spent windows and benches take an account out of rotation", () => {
    observeResponseHeaders(
      "spent",
      "codex",
      {
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-after-seconds": "60",
      },
      NOW,
    );
    expect(unavailability("spent", undefined, NOW)?.reason).toBe("5h window spent");
    expect(unavailability("spent", undefined, NOW + 61_000)).toBeUndefined();

    const exhaustion = observeUpstreamError(
      "benched",
      "codex",
      429,
      undefined,
      JSON.stringify({ error: { type: "usage_limit_reached", resets_at: (NOW + HOUR) / 1000 } }),
      "gpt-5",
      NOW,
    );
    expect(exhaustion?.resetAtMs).toBe(NOW + HOUR);
    const bench = unavailability("benched", "gpt-5", NOW);
    expect(bench?.until).toBeGreaterThanOrEqual(NOW + HOUR);
    expect(bench?.until).toBeLessThan(NOW + HOUR + 15_000);
    expect(
      orderPool([account("benched"), account("spent"), account("ok")], {
        model: "gpt-5",
        sessionKey: undefined,
        nowMs: NOW,
      }).map((a) => a.id),
    ).toEqual(["ok"]);

    // A shorter later bench never shortens the existing one.
    benchAccount(
      "benched",
      { resetAtMs: NOW + 60_000, reason: "x", scope: "account" },
      undefined,
      NOW,
    );
    expect(unavailability("benched", undefined, NOW + 2 * 60_000)).toBeDefined();
    clearAccountCooldown("benched");
    expect(unavailability("benched", undefined, NOW)).toBeUndefined();
  });

  test("a Claude per-model limit benches only that model family", () => {
    observeUpstreamError(
      "claude-1",
      "claude",
      429,
      {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
        "anthropic-ratelimit-unified-reset": String((NOW + HOUR) / 1000),
      },
      undefined,
      "claude-opus-5-5",
      NOW,
    );
    expect(unavailability("claude-1", "claude-opus-5-5", NOW)).toBeDefined();
    expect(unavailability("claude-1", "claude-sonnet-5-5", NOW)).toBeUndefined();
  });

  test("benches and readings survive a restart", () => {
    const created = createAccount({
      provider: "codex",
      kind: "oauth",
      accessToken: "test-access-token",
    });
    observeUpstreamError(
      created.id,
      "codex",
      429,
      undefined,
      JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: 3600 } }),
      undefined,
    );
    resetPoolStateForTests();
    expect(unavailability(created.id, undefined)?.reason).toBe("usage_limit_reached");
  });
});

describe("session keys and client gating", () => {
  test("explicit session headers win and are hashed", () => {
    const key = deriveSessionKey(
      { "X-Claude-Code-Session-Id": "abc" },
      { prompt_cache_key: "zzz" },
    );
    expect(key).toMatch(/^h:[0-9a-f]{24}$/);
    expect(key).not.toContain("abc");
    expect(deriveSessionKey({}, { prompt_cache_key: "zzz" })).toMatch(/^p:/);
    expect(deriveSessionKey({}, { metadata: { user_id: "u_session_1" } })).toMatch(/^m:/);
  });

  test("header-less clients stick by their first turn, not the latest one", () => {
    const first = { role: "user", content: "hello" };
    const turn1 = deriveSessionKey(undefined, { system: "sys", messages: [first] });
    const turn3 = deriveSessionKey(undefined, {
      system: "sys",
      previous_response_id: "resp_2",
      messages: [first, { role: "assistant", content: "hi" }, { role: "user", content: "more" }],
    });
    expect(turn1).toBe(turn3);
    expect(
      deriveSessionKey(undefined, { messages: [{ role: "user", content: "other" }] }),
    ).not.toBe(turn1);
    expect(deriveSessionKey(undefined, {})).toBeUndefined();
  });

  test("only Claude Code counts as a Claude Code client", () => {
    expect(isClaudeCodeClient("claude-cli/2.1.0 (external, cli)")).toBe(true);
    expect(isClaudeCodeClient("python-httpx/0.28")).toBe(false);
    expect(isClaudeCodeClient(undefined)).toBe(false);
  });
});
