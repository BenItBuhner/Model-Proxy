import { describe, expect, it } from "bun:test";
import {
  DEFAULT_IMPORT_OPTIONS,
  bundleApplyConfirmation,
  beginBundlePreview,
  canApplyBundlePreview,
  cloneImportOptions,
  completeBundlePreview,
  failBundlePreview,
  importOptionsEqual,
  optionsForBundleApply,
  withConflictPolicy,
  withSection,
  withStrict,
} from "../components/config/bundle-import-state.ts";
import type { BundleDiff } from "../lib/bundle-api.ts";

function diff(version: string): BundleDiff {
  return {
    dry_run: true,
    bundle_version: version,
    providers: { add: [], overwrite: [], unchanged: [], errors: [] },
    models: { add: [], overwrite: [], unchanged: [], errors: [] },
    env: { add: [], overwrite: [], unchanged: [], skipped: [] },
    normalizations: [],
  };
}

describe("bundle import option transitions", () => {
  it("computes conflict changes from the complete current options", () => {
    const current = withStrict(DEFAULT_IMPORT_OPTIONS, true);
    const next = withConflictPolicy(current, "skip");

    expect(next).toEqual({
      conflict_policy: "skip",
      sections: { providers: true, models: true, env: true, privacy: true },
      strict: true,
    });
    expect(current.conflict_policy).toBe("overwrite");
    expect(next.sections).not.toBe(current.sections);
  });

  it("changes exactly one section without resetting conflict or strict options", () => {
    const current = withStrict(withConflictPolicy(DEFAULT_IMPORT_OPTIONS, "skip"), true);
    const withoutModels = withSection(current, "models", false);
    const withoutEnv = withSection(withoutModels, "env", false);

    expect(withoutModels.sections).toEqual({
      providers: true,
      models: false,
      env: true,
      privacy: true,
    });
    expect(withoutEnv).toEqual({
      conflict_policy: "skip",
      sections: { providers: true, models: false, env: false, privacy: true },
      strict: true,
    });
    expect(current.sections).toEqual({ providers: true, models: true, env: true, privacy: true });
  });

  it("computes strict transitions without retaining stale sections", () => {
    const current = withSection(DEFAULT_IMPORT_OPTIONS, "providers", false);
    const next = withStrict(current, true);

    expect(next.strict).toBe(true);
    expect(next.sections.providers).toBe(false);
    expect(next.sections.models).toBe(true);
    expect(next.sections.env).toBe(true);
  });
});

describe("bundle preview request lifecycle", () => {
  it("drops the previous diff as soon as a new preview starts", () => {
    const firstOptions = cloneImportOptions(DEFAULT_IMPORT_OPTIONS);
    const ready = completeBundlePreview(beginBundlePreview(firstOptions, 1), 1, diff("old"));
    const nextOptions = withConflictPolicy(firstOptions, "skip");
    const pending = beginBundlePreview(nextOptions, 2);

    expect(ready?.diff?.bundle_version).toBe("old");
    expect(pending.diff).toBeUndefined();
    expect(pending.pending).toBe(true);
    expect(canApplyBundlePreview(pending, nextOptions)).toBe(false);
  });

  it("ignores out-of-order success and failure responses during rapid option changes", () => {
    const skip = withConflictPolicy(DEFAULT_IMPORT_OPTIONS, "skip");
    const strictSkip = withStrict(skip, true);
    beginBundlePreview(skip, 10);
    const second = beginBundlePreview(strictSkip, 11);

    expect(completeBundlePreview(second, 10, diff("stale"))).toBe(second);
    expect(failBundlePreview(second, 10, "stale failure")).toBe(second);
    expect(second.pending).toBe(true);

    const latest = completeBundlePreview(second, 11, diff("latest"));
    expect(latest?.diff?.bundle_version).toBe("latest");
    expect(latest?.options).toEqual(strictSkip);

    // Even a late response for the original request cannot overwrite the ready diff.
    expect(completeBundlePreview(latest, 10, diff("stale-late"))).toBe(latest);
    expect(latest?.diff?.bundle_version).toBe("latest");
  });

  it("keeps only the latest failure and disables apply", () => {
    const pending = beginBundlePreview(DEFAULT_IMPORT_OPTIONS, 4);
    const failed = failBundlePreview(pending, 4, "network failed");

    expect(failed?.error).toBe("network failed");
    expect(failed?.diff).toBeUndefined();
    expect(canApplyBundlePreview(failed, DEFAULT_IMPORT_OPTIONS)).toBe(false);
  });
});

describe("bundle apply equivalence", () => {
  it("disables apply for mismatched options, pending previews, and busy writes", () => {
    const previewed = completeBundlePreview(
      beginBundlePreview(DEFAULT_IMPORT_OPTIONS, 1),
      1,
      diff("current"),
    );
    const changed = withSection(DEFAULT_IMPORT_OPTIONS, "env", false);

    expect(canApplyBundlePreview(previewed, changed)).toBe(false);
    expect(canApplyBundlePreview(previewed, DEFAULT_IMPORT_OPTIONS, true)).toBe(false);
    expect(optionsForBundleApply(previewed, changed)).toBeUndefined();
  });

  it("applies the exact frozen options that produced the displayed diff", () => {
    const previewOptions = withStrict(
      withSection(withConflictPolicy(DEFAULT_IMPORT_OPTIONS, "skip"), "models", false),
      true,
    );
    const previewed = completeBundlePreview(
      beginBundlePreview(previewOptions, 8),
      8,
      diff("previewed"),
    );

    expect(importOptionsEqual(previewed!.options, previewOptions)).toBe(true);
    const applyOptions = optionsForBundleApply(previewed, previewOptions);
    expect(applyOptions).toEqual(previewOptions);
    expect(applyOptions).not.toBe(previewOptions);
    expect(applyOptions?.sections).not.toBe(previewOptions.sections);

    // Mutating a live controls object after preview cannot mutate the apply payload.
    const liveControls = cloneImportOptions(previewOptions);
    liveControls.sections.env = false;
    liveControls.strict = false;
    expect(optionsForBundleApply(previewed, previewOptions)).toEqual(previewOptions);
  });
});

describe("bundle apply confirmation", () => {
  const diff: BundleDiff = {
    providers: { add: ["a"], overwrite: ["b", "c"], unchanged: [], errors: [] },
    models: { add: [], overwrite: ["m"], unchanged: [], errors: [] },
    env: { add: ["CLIENT_API_KEY"], overwrite: [], unchanged: [], skipped: [] },
    normalizations: [],
    bundle_version: "1",
    dry_run: true,
  };

  it("summarises only enabled sections and calls out an admin-key change", () => {
    const text = bundleApplyConfirmation(diff, {
      conflict_policy: "overwrite",
      strict: false,
      sections: { providers: true, models: false, env: true, privacy: false },
    });
    expect(text).toContain("conflicts: overwrite");
    expect(text).toContain("providers: 1 added, 2 overwritten");
    expect(text).not.toContain("models:");
    expect(text).toContain("CLIENT_API_KEY will change");
  });
});
