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
  /** `response.payload.id` of the previous turn when continuing a conversation. */
  previous_response_id: string | null;
  /** Prism `cdx1_…` conversation to continue; `null` starts a new one. */
  conversation_id: string | null;
  /**
   * Latest `codexListenSnapshot` from the previous turn (object). The agent
   * stringifies it into `metadata.codex_listen_snapshot`, exactly as the
   * Prism UI does, so the server resumes the SAME codex session.
   */
  listen_snapshot?: unknown;
  /**
   * When `conversation_id` is null: register a real project conversation via
   * Prism's `createProjectConversation` server action before the first turn.
   * Only registered conversations get server-side session snapshots, i.e.
   * only they can be continued. Defaults to true.
   */
  register_conversation?: boolean;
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
  /** Optional idle-time upkeep (e.g. recycle the browser page); never during a turn. */
  recycleIfDue?(): Promise<void>;
  /** Best-effort deletion of Prism conversations the proxy has expired. */
  deleteConversations?(conversationIds: string[]): Promise<void>;
  /** Human-readable transport label for logs/status. */
  readonly label: string;
}

export interface SandboxPublish {
  sandbox_url: string;
  sandbox_token: string;
  sandbox_id?: string;
  sandbox_session_id?: string;
}
