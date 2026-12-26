import { describe, expect, it } from "bun:test";
import {
  INITIAL_COST_SETTINGS_STATE,
  canEditCostSettings,
  canSaveCostSettings,
  costSettingsReducer,
  type CostSettingsState,
} from "../components/observability/cost-settings-state.ts";

function reduce(
  state: CostSettingsState,
  ...actions: Parameters<typeof costSettingsReducer>[1][]
): CostSettingsState {
  return actions.reduce(costSettingsReducer, state);
}

describe("cost settings loading lifecycle", () => {
  it("disables editing and saving until current pricing has loaded", () => {
    const loading = costSettingsReducer(INITIAL_COST_SETTINGS_STATE, { type: "open" });
    expect(loading.status).toBe("loading");
    expect(canEditCostSettings(loading)).toBe(false);
    expect(canSaveCostSettings(loading)).toBe(false);
    expect(costSettingsReducer(loading, { type: "edit", text: "stale edit" })).toBe(loading);
    expect(costSettingsReducer(loading, { type: "saveStarted", generation: 1 })).toBe(loading);

    const ready = costSettingsReducer(loading, {
      type: "loadSucceeded",
      generation: loading.generation,
      text: '{"input_per_1m":0}',
    });
    expect(ready.text).toBe('{"input_per_1m":0}');
    expect(canEditCostSettings(ready)).toBe(true);
    expect(canSaveCostSettings(ready)).toBe(true);
  });

  it("treats empty objects and zero prices as loaded values, not loading or errors", () => {
    const opened = costSettingsReducer(INITIAL_COST_SETTINGS_STATE, { type: "open" });
    const empty = costSettingsReducer(opened, {
      type: "loadSucceeded",
      generation: opened.generation,
      text: "{}",
    });
    expect(empty.status).toBe("ready");
    expect(empty.text).toBe("{}");
    expect(canSaveCostSettings(empty)).toBe(true);

    const zero = costSettingsReducer(empty, {
      type: "edit",
      text: '{"default_pricing":{"user_cost":0}}',
    });
    expect(zero.status).toBe("ready");
    expect(zero.text).toContain(":0");
    expect(zero.message).toBeUndefined();
  });

  it("keeps errors distinct and does not permit saving a stale template", () => {
    const opened = costSettingsReducer(INITIAL_COST_SETTINGS_STATE, { type: "open" });
    const failed = costSettingsReducer(opened, {
      type: "loadFailed",
      generation: opened.generation,
      message: "offline",
    });

    expect(failed.status).toBe("error");
    expect(failed.message).toBe("offline");
    expect(failed.text).toBe("");
    expect(canSaveCostSettings(failed)).toBe(false);
  });

  it("ignores stale load responses across close and rapid reopen", () => {
    const firstOpen = costSettingsReducer(INITIAL_COST_SETTINGS_STATE, { type: "open" });
    const closed = costSettingsReducer(firstOpen, { type: "close" });
    const secondOpen = costSettingsReducer(closed, { type: "open" });

    const afterOldSuccess = costSettingsReducer(secondOpen, {
      type: "loadSucceeded",
      generation: firstOpen.generation,
      text: "stale",
    });
    const afterOldFailure = costSettingsReducer(afterOldSuccess, {
      type: "loadFailed",
      generation: firstOpen.generation,
      message: "stale error",
    });
    expect(afterOldFailure).toBe(secondOpen);
    expect(secondOpen.status).toBe("loading");
    expect(secondOpen.text).toBe("");

    const current = costSettingsReducer(secondOpen, {
      type: "loadSucceeded",
      generation: secondOpen.generation,
      text: "current",
    });
    expect(current.text).toBe("current");
    expect(current.status).toBe("ready");
  });
});

describe("cost settings save lifecycle", () => {
  it("disables repeat saves and ignores stale completion after close", () => {
    const ready = reduce(
      INITIAL_COST_SETTINGS_STATE,
      { type: "open" },
      { type: "loadSucceeded", generation: 1, text: "{}" },
      { type: "saveStarted", generation: 1 },
    );
    expect(ready.saving).toBe(true);
    expect(canSaveCostSettings(ready)).toBe(false);

    const closed = costSettingsReducer(ready, { type: "close" });
    expect(costSettingsReducer(closed, { type: "saveSucceeded", generation: 1 })).toBe(closed);
    expect(
      costSettingsReducer(closed, { type: "saveFailed", generation: 1, message: "late" }),
    ).toBe(closed);
  });

  it("accepts only the current save result", () => {
    const saving = reduce(
      INITIAL_COST_SETTINGS_STATE,
      { type: "open" },
      { type: "loadSucceeded", generation: 1, text: "{}" },
      { type: "saveStarted", generation: 1 },
    );
    const saved = costSettingsReducer(saving, { type: "saveSucceeded", generation: 1 });
    expect(saved.saving).toBe(false);
    expect(saved.message).toBe("saved");

    const failed = costSettingsReducer(saving, {
      type: "saveFailed",
      generation: 1,
      message: "write failed",
    });
    expect(failed.saving).toBe(false);
    expect(failed.message).toBe("write failed");
  });
});
