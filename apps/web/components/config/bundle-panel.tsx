"use client";

import { useRef, useState } from "react";
import { Badge, StatusDot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { login } from "@/lib/endpoints";
import {
  applyBundle,
  downloadBundle,
  exportBundle,
  previewBundle,
  type BundleDiff,
  type ConfigBundle,
  type ImportReport,
} from "@/lib/bundle-api";
import {
  bundleApplyConfirmation,
  DEFAULT_IMPORT_OPTIONS,
  beginBundlePreview,
  canApplyBundlePreview,
  completeBundlePreview,
  failBundlePreview,
  importOptionsEqual,
  optionsForBundleApply,
  withConflictPolicy,
  withSection,
  withStrict,
  type BundlePreviewState,
  type ExplicitImportOptions,
} from "./bundle-import-state";

/**
 * Self-contained panel that combines "Download full config" (export) with
 * an "Import from file" flow that shows a dry-run diff before the operator
 * commits. Designed to drop into `/config` on the page.
 */
export function BundlePanel({ onApplied }: { onApplied?: () => void }): React.ReactElement {
  const [status, setStatus] = useState<string>("idle");
  const [downloading, setDownloading] = useState(false);
  const [reading, setReading] = useState(false);
  const [applying, setApplying] = useState(false);

  const [stagedBundle, setStagedBundle] = useState<ConfigBundle | undefined>();
  const [stagedFilename, setStagedFilename] = useState("");
  const [preview, setPreview] = useState<BundlePreviewState | undefined>();
  const [report, setReport] = useState<ImportReport | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [options, setOptions] = useState<ExplicitImportOptions>(DEFAULT_IMPORT_OPTIONS);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stagedBundleRef = useRef<ConfigBundle | undefined>();
  const optionsRef = useRef(options);
  const previewRef = useRef<BundlePreviewState | undefined>();
  const previewSequenceRef = useRef(0);
  const fileReadSequenceRef = useRef(0);
  const applyInFlightRef = useRef(false);

  const busy = reading || applying;
  const diff = preview?.diff;

  function updatePreview(next: BundlePreviewState | undefined): void {
    previewRef.current = next;
    setPreview(next);
  }

  function clearStaged(): void {
    previewSequenceRef.current += 1;
    fileReadSequenceRef.current += 1;
    stagedBundleRef.current = undefined;
    setStagedBundle(undefined);
    setStagedFilename("");
    updatePreview(undefined);
    setReport(undefined);
    setError(undefined);
    setStatus("idle");
  }

  async function handleExport(): Promise<void> {
    setDownloading(true);
    setStatus("exporting…");
    setError(undefined);
    try {
      const { bundle, filename } = await exportBundle();
      downloadBundle(bundle, filename);
      setStatus(`downloaded ${filename}`);
    } catch (err) {
      setError((err as Error).message);
      setStatus("error");
    } finally {
      setDownloading(false);
    }
  }

  async function requestPreview(
    bundle: ConfigBundle,
    nextOptions: ExplicitImportOptions,
  ): Promise<void> {
    const requestId = ++previewSequenceRef.current;
    updatePreview(beginBundlePreview(nextOptions, requestId));
    setError(undefined);
    setStatus("computing diff…");
    try {
      const nextDiff = await previewBundle(bundle, nextOptions);
      const current = previewRef.current;
      const resolved = completeBundlePreview(current, requestId, nextDiff);
      if (resolved === current || stagedBundleRef.current !== bundle) return;
      updatePreview(resolved);
      setStatus("ready");
    } catch (err) {
      const current = previewRef.current;
      const message = (err as Error).message;
      const failed = failBundlePreview(current, requestId, message);
      if (failed === current) return;
      updatePreview(failed);
      setError(message);
      setStatus("error");
    }
  }

  function changeOptions(nextOptions: ExplicitImportOptions): void {
    optionsRef.current = nextOptions;
    setOptions(nextOptions);
    const bundle = stagedBundleRef.current;
    if (bundle === undefined) {
      previewSequenceRef.current += 1;
      updatePreview(undefined);
      return;
    }
    void requestPreview(bundle, nextOptions);
  }

  async function handleFilePicked(file: File): Promise<void> {
    clearStaged();
    const readId = ++fileReadSequenceRef.current;
    setReading(true);
    setStatus(`reading ${file.name}…`);
    try {
      const text = await file.text();
      if (readId !== fileReadSequenceRef.current) return;
      const bundle = JSON.parse(text) as ConfigBundle;
      stagedBundleRef.current = bundle;
      setStagedBundle(bundle);
      setStagedFilename(file.name);
      if (readId === fileReadSequenceRef.current) setReading(false);
      await requestPreview(bundle, optionsRef.current);
    } catch (err) {
      if (readId !== fileReadSequenceRef.current) return;
      clearStaged();
      setReading(false);
      setError((err as Error).message);
      setStatus("error");
      if (fileInputRef.current !== null) fileInputRef.current.value = "";
    } finally {
      if (readId === fileReadSequenceRef.current) {
        setReading(false);
        if (fileInputRef.current !== null) fileInputRef.current.value = "";
      }
    }
  }

  async function handleRefreshPreview(): Promise<void> {
    const bundle = stagedBundleRef.current;
    if (bundle === undefined || applying) return;
    await requestPreview(bundle, optionsRef.current);
  }

  async function handleApply(): Promise<void> {
    const bundle = stagedBundleRef.current;
    const applyOptions = optionsForBundleApply(previewRef.current, optionsRef.current);
    if (
      bundle === undefined ||
      applyOptions === undefined ||
      applying ||
      applyInFlightRef.current
    ) {
      return;
    }
    const previewDiff = previewRef.current?.diff;
    if (
      previewDiff !== undefined &&
      !window.confirm(bundleApplyConfirmation(previewDiff, applyOptions))
    ) {
      return;
    }

    // A second click in the same render must not issue a duplicate write.
    applyInFlightRef.current = true;
    setApplying(true);
    updatePreview(undefined);
    setStatus("applying…");
    setError(undefined);
    try {
      const result = await applyBundle(bundle, applyOptions);
      setReport(result);
      setStatus(result.aborted ? "aborted (strict)" : "applied");
      if (!result.aborted) {
        const nextClientKey = bundle.setup.environment?.CLIENT_API_KEY;
        const clientKeyChanged =
          applyOptions.sections.env &&
          typeof nextClientKey === "string" &&
          nextClientKey.trim().length > 0 &&
          !result.env.skipped.includes("CLIENT_API_KEY") &&
          (result.env.add.includes("CLIENT_API_KEY") ||
            result.env.overwrite.includes("CLIENT_API_KEY"));
        if (clientKeyChanged) {
          setStatus("re-authenticating…");
          try {
            await login(nextClientKey.trim());
          } catch {
            setError(
              "Config applied, but browser auth changed. Enter the new admin key to continue.",
            );
            setStatus("reauth required");
          }
        }
        // The staged file is now the live config; drop it so the panel does
        // not invite re-previewing and re-applying it. The report stays.
        previewSequenceRef.current += 1;
        fileReadSequenceRef.current += 1;
        stagedBundleRef.current = undefined;
        setStagedBundle(undefined);
        setStagedFilename("");
        onApplied?.();
      }
    } catch (err) {
      setError((err as Error).message);
      setStatus("error");
    } finally {
      applyInFlightRef.current = false;
      setApplying(false);
    }
  }

  const displayedDiff =
    diff !== undefined && preview !== undefined && importOptionsEqual(preview.options, options)
      ? diff
      : undefined;
  const hasErrors =
    (displayedDiff?.providers.errors.length ?? 0) > 0 ||
    (displayedDiff?.models.errors.length ?? 0) > 0;
  const previewPending = preview?.pending === true;
  const applyEnabled = canApplyBundlePreview(preview, options, busy);

  return (
    <Panel
      title="configuration bundle"
      accent
      subtitle="import / export the entire config (providers + models + env + api keys)"
      toolbar={
        <span className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">
          <StatusDot tone={busy || downloading || previewPending ? "phosphor" : "muted"} />
          {status}
        </span>
      }
    >
      <div className="space-y-5 p-5">
        {/* ---- Export ---- */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-ink-700 p-4 shadow-edge">
          <div className="space-y-1">
            <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-bone-700">
              Download full config
            </div>
            <p className="max-w-[52ch] font-mono text-[11px] leading-relaxed text-bone-500">
              Produces a portable JSON bundle of the full running configuration.
              <span className="ml-1 text-alert-500">Contains unmasked API keys.</span>
            </p>
          </div>
          <Button onClick={handleExport} disabled={downloading}>
            {downloading ? "exporting…" : "download"}
          </Button>
        </div>

        {/* ---- Import ---- */}
        <div className="space-y-4 bg-ink-700 p-4 shadow-edge">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-bone-700">
                Import from file
              </div>
              <p className="max-w-[52ch] font-mono text-[11px] leading-relaxed text-bone-500">
                Pick a bundle; a dry-run diff appears before anything is written. Legacy values
                (auth types, compat formats, error actions) are normalized automatically.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                aria-label="Configuration bundle JSON file"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file !== undefined) void handleFilePicked(file);
                }}
              />
              <Button
                variant="outline"
                onClick={() => fileInputRef.current?.click()}
                disabled={busy}
              >
                choose file…
              </Button>
              {stagedBundle !== undefined ? (
                <Button variant="ghost" onClick={clearStaged} disabled={busy}>
                  clear
                </Button>
              ) : null}
            </div>
          </div>

          {/* Options */}
          <div className="grid gap-3 md:grid-cols-3">
            <fieldset disabled={busy}>
              <legend className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-bone-500">
                conflict policy
              </legend>
              <div className="grid grid-cols-2 gap-1">
                {(["overwrite", "skip"] as const).map((policy) => {
                  const active = options.conflict_policy === policy;
                  return (
                    <button
                      key={policy}
                      type="button"
                      aria-pressed={active}
                      onClick={() => changeOptions(withConflictPolicy(optionsRef.current, policy))}
                      className={
                        active
                          ? "h-8 font-mono text-[10px] uppercase tracking-[0.14em] bg-phosphor-100 text-phosphor-500 shadow-edge-phosphor focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500"
                          : "h-8 font-mono text-[10px] uppercase tracking-[0.14em] bg-ink-800 text-bone-500 shadow-edge hover:text-bone-900 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500"
                      }
                    >
                      {policy}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <fieldset disabled={busy}>
              <legend className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-bone-500">
                sections
              </legend>
              <div className="grid grid-cols-3 gap-1">
                {(["providers", "models", "env"] as const).map((section) => {
                  const active = options.sections[section];
                  return (
                    <button
                      key={section}
                      type="button"
                      aria-pressed={active}
                      onClick={() =>
                        changeOptions(
                          withSection(
                            optionsRef.current,
                            section,
                            !optionsRef.current.sections[section],
                          ),
                        )
                      }
                      className={
                        active
                          ? "h-8 font-mono text-[10px] uppercase tracking-[0.14em] bg-phosphor-100 text-phosphor-500 shadow-edge-phosphor focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500"
                          : "h-8 font-mono text-[10px] uppercase tracking-[0.14em] bg-ink-800 text-bone-500 shadow-edge hover:text-bone-900 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500"
                      }
                    >
                      {section}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <fieldset disabled={busy}>
              <legend className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-bone-500">
                strict mode
              </legend>
              <button
                type="button"
                aria-pressed={options.strict}
                onClick={() =>
                  changeOptions(withStrict(optionsRef.current, !optionsRef.current.strict))
                }
                className={
                  options.strict
                    ? "h-8 w-full font-mono text-[10px] uppercase tracking-[0.14em] bg-phosphor-100 text-phosphor-500 shadow-edge-phosphor focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500"
                    : "h-8 w-full font-mono text-[10px] uppercase tracking-[0.14em] bg-ink-800 text-bone-500 shadow-edge hover:text-bone-900 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500"
                }
              >
                {options.strict ? "strict on" : "strict off"}
              </button>
            </fieldset>
          </div>

          {error !== undefined ? (
            <div className="flex items-center gap-3 bg-[rgba(255,59,48,0.08)] px-4 py-2 font-mono text-[11px] shadow-[inset_0_0_0_1px_rgba(255,59,48,0.3)]">
              <StatusDot tone="danger" />
              <span className="text-alert-500">{error}</span>
            </div>
          ) : null}

          {/* Diff preview */}
          {displayedDiff !== undefined && stagedBundle !== undefined ? (
            <div className="space-y-3 bg-ink-800 p-4 shadow-edge">
              <div className="flex items-center justify-between">
                <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-bone-700">
                  preview · {stagedFilename}
                </div>
                <div className="flex items-center gap-2">
                  <Badge tone="muted">v{displayedDiff.bundle_version}</Badge>
                  {hasErrors ? <Badge tone="danger">errors</Badge> : null}
                  {displayedDiff.normalizations.length > 0 ? (
                    <Badge tone="warning">{displayedDiff.normalizations.length} normalized</Badge>
                  ) : null}
                </div>
              </div>

              <SectionSummary label="providers" section={displayedDiff.providers} />
              <SectionSummary label="models" section={displayedDiff.models} />
              <EnvSummary diff={displayedDiff.env} />

              {displayedDiff.normalizations.length > 0 ? (
                <details className="bg-ink-700 p-3 shadow-edge">
                  <summary className="cursor-pointer font-mono text-[10px] uppercase tracking-[0.18em] text-bone-500 hover:text-bone-900">
                    normalizations ({displayedDiff.normalizations.length})
                  </summary>
                  <ul className="mt-2 space-y-1 font-mono text-[10px] text-bone-700">
                    {displayedDiff.normalizations.slice(0, 50).map((n, i) => (
                      <li key={i} className="truncate">
                        <span className="text-bone-300">{n.kind}</span>{" "}
                        <span className="text-phosphor-500">{n.name}</span>{" "}
                        <span className="text-bone-500">{n.path}</span>{" "}
                        <span className="text-alert-500">{String(n.from)}</span>{" "}
                        <span className="text-bone-300">→</span>{" "}
                        <span className="text-phosphor-500">{String(n.to)}</span>
                      </li>
                    ))}
                    {displayedDiff.normalizations.length > 50 ? (
                      <li className="text-bone-300">
                        …and {displayedDiff.normalizations.length - 50} more
                      </li>
                    ) : null}
                  </ul>
                </details>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={handleRefreshPreview}
                  disabled={busy || previewPending}
                >
                  {previewPending ? "previewing…" : "refresh"}
                </Button>
                <Button onClick={handleApply} disabled={!applyEnabled}>
                  {applying ? "applying…" : "apply"}
                </Button>
              </div>
            </div>
          ) : null}

          {stagedBundle !== undefined && displayedDiff === undefined ? (
            <div className="flex flex-wrap items-center justify-between gap-3 bg-ink-800 p-4 shadow-edge">
              <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-bone-300">
                {previewPending
                  ? `updating preview · ${stagedFilename}`
                  : `current preview required · ${stagedFilename}`}
              </span>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={handleRefreshPreview}
                  disabled={busy || previewPending}
                >
                  {previewPending ? "previewing…" : "compute preview"}
                </Button>
                <Button onClick={handleApply} disabled={!applyEnabled}>
                  {applying ? "applying…" : "apply"}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Report */}
          {report !== undefined ? (
            <div className="space-y-2 bg-ink-800 p-4 shadow-edge">
              <div className="flex items-center justify-between">
                <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-bone-700">
                  last import
                </div>
                {report.aborted ? (
                  <Badge tone="danger">aborted</Badge>
                ) : (
                  <Badge tone="phosphor">applied</Badge>
                )}
              </div>
              <div className="grid grid-cols-3 gap-3 font-mono text-[11px] text-bone-700">
                <div>
                  <div className="text-bone-300">providers</div>
                  <div className="text-phosphor-500">{report.applied.providers}</div>
                </div>
                <div>
                  <div className="text-bone-300">models</div>
                  <div className="text-phosphor-500">{report.applied.models}</div>
                </div>
                <div>
                  <div className="text-bone-300">env keys</div>
                  <div className="text-phosphor-500">{report.applied.env}</div>
                </div>
              </div>
              <div className="font-mono text-[10px] text-bone-500">
                providers → {report.paths.providers_dir}
              </div>
              <div className="font-mono text-[10px] text-bone-500">
                models → {report.paths.models_dir}
              </div>
              <div className="font-mono text-[10px] text-bone-500">env → {report.paths.env}</div>
            </div>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

function SectionSummary({
  label,
  section,
}: {
  label: string;
  section: BundleDiff["providers"];
}): React.ReactElement {
  const totals = {
    add: section.add.length,
    overwrite: section.overwrite.length,
    unchanged: section.unchanged.length,
    errors: section.errors.length,
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-bone-700">
          {label}
        </span>
        <Counter label="add" value={totals.add} tone="phosphor" />
        <Counter label="overwrite" value={totals.overwrite} tone="warning" />
        <Counter label="unchanged" value={totals.unchanged} tone="muted" />
        {totals.errors > 0 ? <Counter label="errors" value={totals.errors} tone="danger" /> : null}
      </div>
      {totals.errors > 0 ? (
        <ul className="space-y-0.5 bg-[rgba(255,59,48,0.06)] px-3 py-2 font-mono text-[10px] text-alert-500">
          {section.errors.slice(0, 6).map((e, i) => (
            <li key={i} className="truncate">
              <span className="text-bone-700">{e.name}</span> · {e.error}
            </li>
          ))}
          {section.errors.length > 6 ? (
            <li className="text-bone-300">…and {section.errors.length - 6} more</li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

function EnvSummary({ diff }: { diff: BundleDiff["env"] }): React.ReactElement {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-bone-700">env</span>
        <Counter label="add" value={diff.add.length} tone="phosphor" />
        <Counter label="overwrite" value={diff.overwrite.length} tone="warning" />
        <Counter label="unchanged" value={diff.unchanged.length} tone="muted" />
        {diff.skipped.length > 0 ? (
          <Counter label="skipped" value={diff.skipped.length} tone="muted" />
        ) : null}
      </div>
    </div>
  );
}

function Counter({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: "phosphor" | "warning" | "muted" | "danger";
}): React.ReactElement {
  return (
    <Badge tone={tone}>
      {value} {label}
    </Badge>
  );
}
