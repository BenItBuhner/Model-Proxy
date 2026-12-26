import type { RequestLogRecord } from "@/lib/endpoints";

export interface RequestSelection {
  selectedId?: string;
  record?: RequestLogRecord;
  cleared: boolean;
  /** The record is no longer in the visible page (newer requests pushed it
   * off) and is shown from the last copy seen. */
  outOfView?: boolean;
}

/** Reconcile a selection with the currently visible result set. Explicit view
 * changes (filters, paging) clear the selection at the call site. A selected
 * row that merely scrolled off the live page keeps showing its last-seen copy
 * (`retained`) so polling never closes the detail an operator is reading. A
 * selection is never silently retargeted to an unrelated row. */
export function reconcileRequestSelection(
  records: RequestLogRecord[],
  selectedId: string | undefined,
  autoSelectFirst = false,
  retained?: RequestLogRecord,
): RequestSelection {
  if (selectedId !== undefined) {
    const record = records.find((candidate) => candidate.requestId === selectedId);
    if (record !== undefined) return { selectedId, record, cleared: false };
    if (retained?.requestId === selectedId) {
      return { selectedId, record: retained, cleared: false, outOfView: true };
    }
    return { selectedId: undefined, record: undefined, cleared: true };
  }

  const first = autoSelectFirst ? records[0] : undefined;
  return {
    selectedId: first?.requestId,
    record: first,
    cleared: false,
  };
}

export function isCurrentRequestResponse(
  selectedId: string | undefined,
  responseRequestId: string,
  responseSequence: number,
  currentSequence: number,
): boolean {
  return selectedId === responseRequestId && responseSequence === currentSequence;
}

export function traceForSelectedRequest<T extends { requestId: string }>(
  trace: T | undefined,
  selectedId: string | undefined,
): T | undefined {
  return selectedId !== undefined && trace?.requestId === selectedId ? trace : undefined;
}
