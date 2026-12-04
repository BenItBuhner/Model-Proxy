import type { EnvEntry } from "@/lib/endpoints";

export interface EnvRowDraft {
  key: string;
  value: string;
  masked: boolean;
  touched: boolean;
}

export interface EnvDraftState {
  rows: EnvRowDraft[];
  /** Explicit rather than derived from row.touched: deleting every row is a
   * dirty draft too, even though there are no touched rows left to inspect. */
  dirty: boolean;
}

export function envDraftFromEntries(entries: EnvEntry[]): EnvDraftState {
  return {
    rows: entries.map((entry) => ({ ...entry, touched: false })),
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
  rows[index] = { ...previous, ...patch, touched: true };
  return { rows, dirty: true };
}

export function addEnvRow(current: EnvDraftState): EnvDraftState {
  return {
    rows: [...current.rows, { key: "", value: "", masked: false, touched: true }],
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
): EnvDraftState {
  return current.dirty ? current : envDraftFromEntries(entries);
}

export function envEntriesForSave(draft: EnvDraftState): Array<{ key: string; value: string }> {
  return draft.rows
    .filter((row) => row.key.trim().length > 0)
    .map((row) => ({ key: row.key.trim(), value: row.value }));
}
