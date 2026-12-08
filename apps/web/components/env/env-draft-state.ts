import type { EnvEntry } from "@/lib/endpoints";

export interface EnvRowDraft {
  key: string;
  value: string;
  masked: boolean;
  touched: boolean;
  /** Stored key this row was loaded from; undefined for rows added locally. */
  sourceKey?: string;
  /** `value` is the server's masked display text, not the real secret. Such a
   * row is saved by reference (`keepFrom`) until its value is edited. */
  hidden: boolean;
}

export type EnvSaveEntry = { key: string; value: string } | { key: string; keepFrom: string };

export interface EnvDraftState {
  rows: EnvRowDraft[];
  /** Explicit rather than derived from row.touched: deleting every row is a
   * dirty draft too, even though there are no touched rows left to inspect. */
  dirty: boolean;
}

export function envDraftFromEntries(entries: EnvEntry[], revealed = false): EnvDraftState {
  return {
    rows: entries.map((entry) => ({
      ...entry,
      touched: false,
      sourceKey: entry.key,
      hidden: entry.masked && !revealed,
    })),
    dirty: false,
  };
}

export function updateEnvRow(
  current: EnvDraftState,
  index: number,
  patch: Partial<Pick<EnvRowDraft, "key" | "value">>,
): EnvDraftState {
  const previous = current.rows[index];
  if (previous === undefined) return current;
  const rows = [...current.rows];
  rows[index] = {
    ...previous,
    ...patch,
    touched: true,
    hidden: previous.hidden && patch.value === undefined,
  };
  return { rows, dirty: true };
}

export function addEnvRow(current: EnvDraftState): EnvDraftState {
  return {
    rows: [...current.rows, { key: "", value: "", masked: false, touched: true, hidden: false }],
    dirty: true,
  };
}

export function removeEnvRow(current: EnvDraftState, index: number): EnvDraftState {
  if (current.rows[index] === undefined) return current;
  return { rows: current.rows.filter((_, rowIndex) => rowIndex !== index), dirty: true };
}

/** Poll and reveal responses pass through this guard at application time, not
 * merely before fetch. An edit made while the request was in flight therefore
 * cannot be overwritten by that response. */
export function applyEnvSnapshot(
  current: EnvDraftState,
  entries: EnvEntry[],
  revealed = false,
): EnvDraftState {
  return current.dirty ? current : envDraftFromEntries(entries, revealed);
}

export function envEntriesForSave(draft: EnvDraftState): EnvSaveEntry[] {
  return draft.rows
    .filter((row) => row.key.trim().length > 0)
    .map((row) =>
      row.hidden && row.sourceKey !== undefined
        ? { key: row.key.trim(), keepFrom: row.sourceKey }
        : { key: row.key.trim(), value: row.value },
    );
}
