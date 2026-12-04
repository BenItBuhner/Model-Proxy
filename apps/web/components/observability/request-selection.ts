import type { RequestLogRecord } from "@/lib/endpoints";

export interface RequestSelection {
  selectedId?: string;
  record?: RequestLogRecord;
  cleared: boolean;
}

/** Reconcile a selection with the currently visible result set. A selection
 * that was filtered or paged out is cleared; it is never represented by a
 * cached record and never silently retargeted to an unrelated row. */
export function reconcileRequestSelection(
  records: RequestLogRecord[],
  selectedId: string | undefined,
  autoSelectFirst = false,
): RequestSelection {
  if (selectedId !== undefined) {
    const record = records.find((candidate) => candidate.requestId === selectedId);
    return record === undefined
      ? { selectedId: undefined, record: undefined, cleared: true }
      : { selectedId, record, cleared: false };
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
