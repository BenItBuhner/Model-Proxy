"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { EventTimeline } from "@/components/test/event-timeline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel, PanelBody } from "@/components/ui/panel";
import { getStoredCompletion, type RequestLogRecord } from "@/lib/endpoints";
import type { RequestEvent } from "@model-proxy/contracts/api/events.ts";
import { truncate } from "@/lib/utils";
import { FusionPipelineView, type FusionTraceLike } from "./fusion-pipeline-view";
import { formatCount, formatDurationMs, formatUsd } from "@/lib/format";
import { isCurrentRequestResponse, traceForSelectedRequest } from "./request-selection";

export interface RequestTrace {
  requestId: string;
  finished: boolean;
  startedAt: string;
  events: RequestEvent[];
}

/** Shape of the fusion_trace data from the server response. */
interface FusionTrace {
  version: number;
  effort: number;
  complexityScore: number;
  complexityReason: string;
  subTaskCount: number;
  subTasks?: Array<{
    id: string;
    focus: string;
    model: string;
    description: string;
  }>;
  summaries?: Array<{
    label: string;
    text: string;
    at: string;
  }>;
  subagentDetails?: Array<{
    id: string;
    focus_area: string;
    success: boolean;
    modelRouting: string;
    durationMs: number;
    outputLength: number;
    contextWindow?: number;
    inputBudgetTokens?: number;
    outputBudgetTokens?: number;
    contextMessageCount?: number;
    droppedMessageCount?: number;
    packedContextTokens?: number;
    contextPack?: Record<string, unknown>;
  }>;
  steps?: Array<{
    type: string;
    label: string;
    durationMs: number;
    modelRouting?: string;
    details?: Record<string, unknown>;
  }>;
  costs?: Array<{
    modelRouting: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    userCostUsd: number;
    typicalCostUsd: number;
  }>;
  totalCostUsd: number;
  totalTokens: number;
  cacheHit: boolean;
  fusedByModelRouting: string;
}

export function RequestDetailPanel({
  record,
  trace,
  loadingTrace,
}: {
  record: RequestLogRecord | undefined;
  trace: RequestTrace | undefined;
  loadingTrace: boolean;
}): React.ReactElement {
  const [completionPreview, setCompletionPreview] = useState<string | undefined>();
  const [completionError, setCompletionError] = useState<string | undefined>();
  const [completionBody, setCompletionBody] = useState<Record<string, unknown> | undefined>();
  const [completionSourceId, setCompletionSourceId] = useState<string | undefined>();
  const [completionLoading, setCompletionLoading] = useState(false);
  const completionSequenceRef = useRef(0);
  const requestId = record?.requestId;
  const requestIdRef = useRef(requestId);
  requestIdRef.current = requestId;
  const selectedTrace = traceForSelectedRequest(trace, requestId);

  useEffect(() => {
    // Invalidate a completion request before clearing the previous request's UI.
    completionSequenceRef.current += 1;
    setCompletionBody(undefined);
    setCompletionPreview(undefined);
    setCompletionError(undefined);
    setCompletionSourceId(undefined);
    setCompletionLoading(false);
  }, [requestId]);

  // Extract fusion trace from the completion body or event trace
  const fusionTrace: FusionTrace | undefined = useMemo(() => {
    // Option 1: From stored completion body
    if (completionBody && completionSourceId === requestId) {
      const response = completionBody["response"] as Record<string, unknown> | undefined;
      const body = (response?.["body"] ?? completionBody) as Record<string, unknown> | undefined;
      if (body?.["fusion_trace"]) return body["fusion_trace"] as FusionTrace;
    }
    // Option 2: From event trace (request.finished carries fusionTrace)
    if (selectedTrace?.events) {
      for (const evt of selectedTrace.events) {
        if (evt.type === "request.finished" && evt.fusionTrace) {
          return evt.fusionTrace as unknown as FusionTrace;
        }
      }
    }
    return undefined;
  }, [completionBody, completionSourceId, requestId, selectedTrace]);

  const loadCompletion = async (): Promise<void> => {
    const completionRequestId = record?.requestId;
    if (completionRequestId === undefined) return;
    const sequence = ++completionSequenceRef.current;
    setCompletionLoading(true);
    setCompletionBody(undefined);
    setCompletionPreview(undefined);
    setCompletionError(undefined);
    setCompletionSourceId(undefined);
    try {
      const result = await getStoredCompletion(completionRequestId);
      if (
        !isCurrentRequestResponse(
          requestIdRef.current,
          completionRequestId,
          sequence,
          completionSequenceRef.current,
        )
      )
        return;
      setCompletionBody(result.completion);
      setCompletionPreview(JSON.stringify(result.completion, null, 2).slice(0, 4000));
      setCompletionSourceId(completionRequestId);
      setCompletionError(undefined);
      setCompletionLoading(false);
    } catch (err) {
      if (
        !isCurrentRequestResponse(
          requestIdRef.current,
          completionRequestId,
          sequence,
          completionSequenceRef.current,
        )
      )
        return;
      setCompletionPreview(undefined);
      setCompletionBody(undefined);
      setCompletionSourceId(completionRequestId);
      setCompletionError((err as Error).message);
      setCompletionLoading(false);
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-5">
      <Panel
        title="Selected request"
        subtitle={record !== undefined ? truncate(record.requestId, 18) : "none"}
        accent
        toolbar={loadingTrace ? <Badge tone="muted">Loading</Badge> : undefined}
      >
        <PanelBody className="space-y-3">
          {record === undefined ? (
            <div className="text-xs text-bone-300">
              Select a request to inspect routing decisions
            </div>
          ) : (
            <>
              <KV label="Request ID" value={record.requestId} />
              <KV label="State" value={record.state} />
              <KV label="Endpoint" value={`${record.method} ${record.endpoint}`} />
              <KV
                label="Route"
                value={`${record.resolvedProvider ?? "-"}/${record.resolvedModel ?? "-"}`}
              />
              <KV label="API key" value={record.apiKeyEnvVar ?? "-"} />
              <KV label="Duration" value={formatDurationMs(record.elapsedMs)} />
              <KV label="Tokens" value={formatCount(record.totalTokens)} />
              <KV
                label="Saved"
                value={`${formatUsd(record.savedCostUsd)} (${formatUsd(record.typicalCostUsd)} typical)`}
              />
              <KV
                label="Cache"
                value={cacheSummary(
                  record.cacheReadTokens,
                  record.cacheCreationTokens,
                  record.matchedTokens,
                  record.isCacheHit,
                )}
              />
              {record.privacyMode !== undefined ? (
                <>
                  <KV
                    label="Privacy"
                    value={`${record.privacyMode} · ${record.privacyProfile ?? "-"}`}
                  />
                  <KV
                    label="Privacy findings"
                    value={`${record.privacyFindings ?? 0}${record.privacyBlocked === true ? " · blocked" : ""} · ${record.privacyLatencyMs ?? 0} ms`}
                  />
                </>
              ) : null}
              {record.errorMessage !== undefined ? (
                <div className="rounded-sm bg-alert-500/8 p-3 font-mono text-[11px] leading-5 text-alert-500 shadow-[inset_0_0_0_1px_rgba(255,59,48,0.18)]">
                  {record.errorType ?? "Error"}: {record.errorMessage}
                </div>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={completionLoading}
                onClick={() => void loadCompletion()}
              >
                {completionLoading ? "Loading completion…" : "Load stored completion"}
              </Button>
              {completionSourceId === requestId && completionError !== undefined ? (
                <div className="text-xs text-alert-500">{completionError}</div>
              ) : null}
              {completionSourceId === requestId && completionPreview !== undefined ? (
                <pre className="max-h-64 overflow-auto bg-ink-900 p-3 font-mono text-[10px] leading-5 text-bone-500 shadow-edge">
                  {completionPreview}
                </pre>
              ) : null}
            </>
          )}
        </PanelBody>
      </Panel>

      {/* Fusion Pipeline — live interactive view while running, identical
          retained state once complete (falls back to stored trace). */}
      <FusionPipelineView
        events={selectedTrace?.events ?? []}
        live={selectedTrace?.finished === false || record?.state === "running"}
        fallbackTrace={fusionTrace as FusionTraceLike | undefined}
      />

      <Panel
        title="Verbose event trace"
        accent
        className="min-h-0 flex-1"
        bodyClassName="h-[520px]"
      >
        <EventTimeline
          events={selectedTrace?.events ?? []}
          live={selectedTrace?.finished === false}
        />
      </Panel>
    </div>
  );
}

function KV({ label, value }: { label: string; value: string }): React.ReactElement {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="shrink-0 text-xs text-bone-300">{label}</span>
      <span className="min-w-0 break-all text-right text-xs text-bone-700">{value}</span>
    </div>
  );
}

function cacheSummary(
  cacheReadTokens: number | undefined,
  cacheCreationTokens: number | undefined,
  matchedTokens: number | undefined,
  isCacheHit: boolean | undefined,
): string {
  const parts: string[] = [];
  if ((cacheReadTokens ?? 0) > 0) parts.push(`${formatCount(cacheReadTokens)} cached`);
  if ((cacheCreationTokens ?? 0) > 0) parts.push(`${formatCount(cacheCreationTokens)} written`);
  if ((matchedTokens ?? 0) > 0) parts.push(`${formatCount(matchedTokens)} matched`);
  if (parts.length === 0) return isCacheHit === true ? "hit" : "miss";
  return parts.join(" · ");
}
