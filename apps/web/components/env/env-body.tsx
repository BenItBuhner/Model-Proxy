"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge, StatusDot } from "@/components/ui/badge";
import { getEnv, saveEnv } from "@/lib/endpoints";
import {
  addEnvRow,
  applyEnvSnapshot,
  envDraftFromEntries,
  envEntriesForSave,
  removeEnvRow,
  updateEnvRow,
  type EnvDraftState,
} from "./env-draft-state";

export function EnvBody({ embedded = false }: { embedded?: boolean }): React.ReactElement {
  const [draft, setDraft] = useState<EnvDraftState>({ rows: [], dirty: false });
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [status, setStatus] = useState<string | undefined>();
  const [revealed, setRevealed] = useState(false);
  const [saving, setSaving] = useState(false);

  const draftRef = useRef(draft);
  const revealedRef = useRef(revealed);
  const loadSequenceRef = useRef(0);

  const commitDraft = useCallback((next: EnvDraftState): void => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const load = useCallback(
    async (reveal = revealedRef.current, force = false): Promise<void> => {
      if (!force && draftRef.current.dirty) return;
      const sequence = ++loadSequenceRef.current;
      try {
        const result = await getEnv(reveal);
        if (sequence !== loadSequenceRef.current) return;
        const current = draftRef.current;
        const next = force
          ? envDraftFromEntries(result.entries, reveal)
          : applyEnvSnapshot(current, result.entries, reveal);
        if (next !== current) commitDraft(next);
        setPath(result.path);
        setError(undefined);
      } catch (err) {
        if (sequence === loadSequenceRef.current) setError((err as Error).message);
      }
    },
    [commitDraft],
  );

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 5000);
    return () => {
      loadSequenceRef.current += 1;
      clearInterval(id);
    };
  }, [load]);

  function changeRow(index: number, patch: { key?: string; value?: string }): void {
    commitDraft(updateEnvRow(draftRef.current, index, patch));
    setStatus(undefined);
  }

  function addRow(): void {
    commitDraft(addEnvRow(draftRef.current));
    setStatus(undefined);
  }

  function removeRow(index: number): void {
    commitDraft(removeEnvRow(draftRef.current, index));
    setStatus(undefined);
  }

  function toggleRevealed(): void {
    // Revealing needs a fresh snapshot, which would discard local edits; the
    // button is disabled while the draft is dirty.
    if (draftRef.current.dirty) return;
    const next = !revealedRef.current;
    revealedRef.current = next;
    setRevealed(next);
    void load(next, true);
  }

  async function persist(): Promise<void> {
    if (saving) return;
    setSaving(true);
    setStatus("saving…");
    try {
      const result = await saveEnv(envEntriesForSave(draftRef.current));
      setStatus(
        result.skipped.length > 0
          ? `saved · ${result.applied} applied · ${result.skipped.length} skipped`
          : `saved · ${result.applied} applied`,
      );
      await load(revealedRef.current, true);
    } catch (err) {
      setStatus(`error: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  }

  const rows = draft.rows;
  const actions = (
    <>
      <Button
        variant="outline"
        onClick={toggleRevealed}
        disabled={saving || draft.dirty}
        title={draft.dirty ? "save or discard edits before revealing secrets" : undefined}
      >
        {revealed ? "hide secrets" : "reveal secrets"}
      </Button>
      <Button variant="outline" onClick={addRow} disabled={saving}>
        + row
      </Button>
      <Button onClick={persist} disabled={saving}>
        {saving ? "saving…" : "save"}
      </Button>
    </>
  );

  return (
    <>
      {embedded ? (
        <div className="mb-6 flex flex-wrap items-center justify-end gap-2">{actions}</div>
      ) : (
        <PageHeader
          eyebrow="environment"
          title="Runtime variables"
          description="Read-write access to the runtime .env file. Changes persist to disk and apply live without a restart."
          actions={actions}
        />
      )}

      {error !== undefined ? (
        <div className="mb-6 flex items-center gap-3 bg-[rgba(255,59,48,0.08)] px-4 py-3 font-mono text-[11px] shadow-[inset_0_0_0_1px_rgba(255,59,48,0.3)]">
          <StatusDot tone="danger" />
          <span className="text-alert-500">{error}</span>
        </div>
      ) : null}

      <Panel
        title={`env (${rows.length})${draft.dirty ? " · unsaved" : ""}`}
        accent
        subtitle={path}
        toolbar={
          status !== undefined ? (
            <span
              className="font-mono text-[10px] uppercase tracking-[0.18em] text-bone-300"
              role="status"
            >
              {status}
            </span>
          ) : null
        }
      >
        <div className="divide-y divide-ink-500">
          {rows.length === 0 ? (
            <div className="p-12 text-center font-mono text-[11px] uppercase tracking-[0.2em] text-bone-300">
              {draft.dirty
                ? "all rows marked for deletion · save to apply"
                : "no entries · click + row to add"}
            </div>
          ) : (
            rows.map((row, index) => {
              const keyId = `env-key-${index}`;
              const valueId = `env-value-${index}`;
              return (
                <div
                  key={index}
                  className="grid grid-cols-[minmax(0,3fr)_minmax(0,6fr)_auto] items-center gap-3 px-5 py-3"
                >
                  <div>
                    <label className="sr-only" htmlFor={keyId}>
                      Environment variable name, row {index + 1}
                    </label>
                    <Input
                      id={keyId}
                      value={row.key}
                      disabled={saving}
                      onChange={(event) =>
                        changeRow(index, { key: event.target.value.toUpperCase() })
                      }
                      placeholder="VAR_NAME"
                      monospace
                    />
                  </div>
                  <div className="relative">
                    <label className="sr-only" htmlFor={valueId}>
                      Environment variable value, row {index + 1}
                    </label>
                    <Input
                      id={valueId}
                      // A hidden row holds the server's masked display text;
                      // never let typing append to it.
                      value={row.hidden ? "" : row.value}
                      disabled={saving}
                      onChange={(event) => changeRow(index, { value: event.target.value })}
                      placeholder={row.hidden ? `${row.value} · unchanged` : "value"}
                      monospace
                      type={row.masked && !revealed ? "password" : "text"}
                    />
                    {row.masked && !revealed ? (
                      <span className="absolute right-2 top-1/2 -translate-y-1/2">
                        <Badge tone="warning">secret</Badge>
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => removeRow(index)}
                    className="font-mono text-[10px] uppercase tracking-[0.18em] text-bone-300 transition-colors hover:text-alert-500 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500 disabled:opacity-40"
                    title="remove row"
                  >
                    remove<span className="sr-only"> row {index + 1}</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </Panel>
    </>
  );
}
