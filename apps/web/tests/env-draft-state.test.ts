import { describe, expect, it } from "bun:test";
import {
  addEnvRow,
  applyEnvSnapshot,
  envDraftFromEntries,
  envEntriesForSave,
  removeEnvRow,
  updateEnvRow,
} from "../components/env/env-draft-state.ts";

const initial = envDraftFromEntries([
  { key: "OPENAI_API_KEY", value: "••••••••", masked: true },
  { key: "REGION", value: "us-east", masked: false },
]);

describe("environment draft dirtiness", () => {
  it("marks row removal dirty even when the deleted row was untouched", () => {
    const next = removeEnvRow(initial, 0);

    expect(next.dirty).toBe(true);
    expect(next.rows.map((row) => row.key)).toEqual(["REGION"]);
    expect(next.rows[0]?.touched).toBe(false);
    expect(envEntriesForSave(next)).toEqual([{ key: "REGION", value: "us-east" }]);
  });

  it("keeps deletion dirty when no rows remain, allowing save to delete everything", () => {
    const oneRow = envDraftFromEntries([{ key: "ONLY", value: "value", masked: false }]);
    const empty = removeEnvRow(oneRow, 0);

    expect(empty.rows).toEqual([]);
    expect(empty.dirty).toBe(true);
    expect(envEntriesForSave(empty)).toEqual([]);
  });

  it("tracks edits and additions without mutating secret metadata", () => {
    const edited = updateEnvRow(initial, 0, { value: "replacement" });
    const added = addEnvRow(edited);

    expect(edited.dirty).toBe(true);
    expect(edited.rows[0]).toEqual({
      key: "OPENAI_API_KEY",
      value: "replacement",
      masked: true,
      touched: true,
      sourceKey: "OPENAI_API_KEY",
      hidden: false,
    });
    expect(initial.rows[0]?.value).toBe("••••••••");
    expect(added.rows.at(-1)).toEqual({
      key: "",
      value: "",
      masked: false,
      touched: true,
      hidden: false,
    });
  });
});

describe("environment polling and reveal snapshots", () => {
  it("never overwrites a dirty edit with a polling response", () => {
    const edited = updateEnvRow(initial, 1, { value: "eu-west" });
    const polled = applyEnvSnapshot(edited, [
      { key: "OPENAI_API_KEY", value: "new-server-secret", masked: false },
      { key: "REGION", value: "server-value", masked: false },
    ]);

    expect(polled).toBe(edited);
    expect(polled.rows[1]?.value).toBe("eu-west");
  });

  it("never resurrects a deleted row when a poll or reveal response arrives", () => {
    const deleted = removeEnvRow(initial, 0);
    const polled = applyEnvSnapshot(deleted, [
      { key: "OPENAI_API_KEY", value: "revealed-secret", masked: false },
      { key: "REGION", value: "us-east", masked: false },
    ]);

    expect(polled).toBe(deleted);
    expect(polled.rows.map((row) => row.key)).toEqual(["REGION"]);
    expect(polled.dirty).toBe(true);
  });

  it("accepts fresh secret values only while the draft is clean", () => {
    const next = applyEnvSnapshot(initial, [
      { key: "OPENAI_API_KEY", value: "actual-secret", masked: false },
      { key: "REGION", value: "us-east", masked: false },
    ]);

    expect(next).not.toBe(initial);
    expect(next.dirty).toBe(false);
    expect(next.rows[0]).toEqual({
      key: "OPENAI_API_KEY",
      value: "actual-secret",
      masked: false,
      touched: false,
      sourceKey: "OPENAI_API_KEY",
      hidden: false,
    });
  });
});

describe("saving masked secrets", () => {
  it("sends untouched hidden secrets by reference, never their masked text", () => {
    const added = updateEnvRow(addEnvRow(initial), 2, { key: "NEW", value: "v" });
    expect(envEntriesForSave(added)).toEqual([
      { key: "OPENAI_API_KEY", keepFrom: "OPENAI_API_KEY" },
      { key: "REGION", value: "us-east" },
      { key: "NEW", value: "v" },
    ]);
  });

  it("keeps the stored value when a hidden secret is only renamed", () => {
    const renamed = updateEnvRow(initial, 0, { key: "OPENAI_KEY_2" });
    expect(envEntriesForSave(renamed)[0]).toEqual({
      key: "OPENAI_KEY_2",
      keepFrom: "OPENAI_API_KEY",
    });
  });

  it("sends revealed secrets by value", () => {
    const revealed = envDraftFromEntries(
      [{ key: "OPENAI_API_KEY", value: "real", masked: true }],
      true,
    );
    expect(envEntriesForSave(revealed)).toEqual([{ key: "OPENAI_API_KEY", value: "real" }]);
  });
});
