import type { BundleDiff, ImportConflictPolicy, ImportOptions } from "@/lib/bundle-api";

export type BundleSection = "providers" | "models" | "env" | "privacy";

/** The panel always uses a complete options object. This avoids relying on
 * server-side defaults when comparing a preview with a later apply. */
export type ExplicitImportOptions = Required<Pick<ImportOptions, "conflict_policy" | "strict">> & {
  sections: Record<BundleSection, boolean>;
};

export const DEFAULT_IMPORT_OPTIONS: ExplicitImportOptions = {
  conflict_policy: "overwrite",
  sections: { providers: true, models: true, env: true, privacy: true },
  strict: false,
};

export interface BundlePreviewState {
  requestId: number;
  options: ExplicitImportOptions;
  pending: boolean;
  diff?: BundleDiff;
  error?: string;
}

export function cloneImportOptions(options: ExplicitImportOptions): ExplicitImportOptions {
  return { ...options, sections: { ...options.sections } };
}

export function importOptionsEqual(
  left: ExplicitImportOptions,
  right: ExplicitImportOptions,
): boolean {
  return (
    left.conflict_policy === right.conflict_policy &&
    left.strict === right.strict &&
    left.sections.providers === right.sections.providers &&
    left.sections.models === right.sections.models &&
    left.sections.env === right.sections.env &&
    left.sections.privacy === right.sections.privacy
  );
}

export function withConflictPolicy(
  current: ExplicitImportOptions,
  conflictPolicy: ImportConflictPolicy,
): ExplicitImportOptions {
  return { ...cloneImportOptions(current), conflict_policy: conflictPolicy };
}

export function withSection(
  current: ExplicitImportOptions,
  section: BundleSection,
  enabled: boolean,
): ExplicitImportOptions {
  return {
    ...cloneImportOptions(current),
    sections: { ...current.sections, [section]: enabled },
  };
}

export function withStrict(current: ExplicitImportOptions, strict: boolean): ExplicitImportOptions {
  return { ...cloneImportOptions(current), strict };
}

/** Starting a request deliberately drops the previous diff. A diff for other
 * options (or for a server state before a successful apply) is never applicable. */
export function beginBundlePreview(
  options: ExplicitImportOptions,
  requestId: number,
): BundlePreviewState {
  return {
    requestId,
    options: cloneImportOptions(options),
    pending: true,
  };
}

/** Completion is identified by request id, so a slow response cannot replace a
 * newer preview even when it resolves last. */
export function completeBundlePreview(
  current: BundlePreviewState | undefined,
  requestId: number,
  diff: BundleDiff,
): BundlePreviewState | undefined {
  if (current === undefined || current.requestId !== requestId || !current.pending) {
    return current;
  }
  return { ...current, pending: false, diff, error: undefined };
}

export function failBundlePreview(
  current: BundlePreviewState | undefined,
  requestId: number,
  error: string,
): BundlePreviewState | undefined {
  if (current === undefined || current.requestId !== requestId || !current.pending) {
    return current;
  }
  return { ...current, pending: false, error };
}

export function canApplyBundlePreview(
  preview: BundlePreviewState | undefined,
  currentOptions: ExplicitImportOptions,
  busy = false,
): boolean {
  return (
    !busy &&
    preview !== undefined &&
    !preview.pending &&
    preview.diff !== undefined &&
    preview.error === undefined &&
    importOptionsEqual(preview.options, currentOptions)
  );
}

/** Returns the frozen preview options, not the live controls. Callers must use
 * this value for apply so the request is exactly the operation that was shown. */
export function optionsForBundleApply(
  preview: BundlePreviewState | undefined,
  currentOptions: ExplicitImportOptions,
): ExplicitImportOptions | undefined {
  if (preview === undefined || !canApplyBundlePreview(preview, currentOptions)) return undefined;
  return cloneImportOptions(preview.options);
}

/** Confirmation text for an apply. Only sections that are enabled count, and
 * the CLIENT_API_KEY call-out exists because applying it logs the browser out. */
export function bundleApplyConfirmation(diff: BundleDiff, options: ExplicitImportOptions): string {
  const lines: string[] = [];
  const describe = (label: string, section: { add: string[]; overwrite: string[] }): void => {
    lines.push(`${label}: ${section.add.length} added, ${section.overwrite.length} overwritten`);
  };
  if (options.sections.providers) describe("providers", diff.providers);
  if (options.sections.models) describe("models", diff.models);
  if (options.sections.env) {
    describe("settings & secrets", diff.env);
    if ([...diff.env.add, ...diff.env.overwrite].includes("CLIENT_API_KEY")) {
      lines.push("CLIENT_API_KEY will change; this browser session will re-authenticate.");
    }
  }
  if (options.sections.privacy) {
    lines.push("privacy: policy and custom rules will be applied");
  }
  return [`Apply this bundle (conflicts: ${options.conflict_policy})?`, "", ...lines].join("\n");
}
