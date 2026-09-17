/**
 * Shapes exchanged with Model-Proxy's `/prism/worker/*` protocol. These mirror
 * the server's `PrismJob` / worker-result contract; kept local so the agent has
 * no hard build dependency on the server package for its wire types.
 */

export interface PrismJobEndpoints {
  start: string;
  status: string;
  stop: string;
}

export interface PrismJobRequest {
  model: string;
  input: unknown[];
  metadata: Record<string, unknown>;
  tool_mode: "client_tools" | "chat";
  previous_response_id: string | null;
  conversation_id: string | null;
}

export interface PrismJob {
  id: string;
  created_at: number;
  kind: "chat.completions";
  attempt: number;
  deadline_ms: number;
  prism_endpoints: PrismJobEndpoints;
  request: PrismJobRequest;
}

/** What a worker returns to `/prism/worker/complete` for one turn. */
export type WorkerResult =
  | { ok: true; envelope: Record<string, unknown> }
  | { ok: false; error: { message: string; type: string; code: string; status?: number } };

/** Something that can fulfil a Prism turn + report session/sandbox state. */
export interface TurnExecutor {
  /** Bring the transport up (launch browser, open pages). */
  start(): Promise<void>;
  /** Tear the transport down. */
  stop(): Promise<void>;
  /** True when the Prism session is authenticated. */
  isSignedIn(): Promise<boolean>;
  /**
   * Ensure a usable sandbox exists; returns credentials to publish to
   * Model-Proxy, or `undefined` if none could be provisioned.
   */
  ensureSandbox(force: boolean): Promise<SandboxPublish | undefined>;
  /** Fulfil one Prism turn. */
  runTurn(job: PrismJob, deadlineMs: number): Promise<WorkerResult>;
  /** Human-readable transport label for logs/status. */
  readonly label: string;
}

export interface SandboxPublish {
  sandbox_url: string;
  sandbox_token: string;
  sandbox_id?: string;
  sandbox_session_id?: string;
}
