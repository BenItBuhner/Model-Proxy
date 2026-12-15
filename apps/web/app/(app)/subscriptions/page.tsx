"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, ChevronDown } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Panel, PanelBody } from "@/components/ui/panel";
import { ApiException } from "@/lib/api";
import {
  addClaudeSetupToken,
  attachProviderToken,
  completeCodexBrowserLogin,
  deletePoolAccount,
  getPoolStatus,
  importLocalCodexLogin,
  listPoolAccounts,
  patchPoolAccount,
  pollCodexDeviceLogin,
  pollSuperGrokDeviceLogin,
  poolAccountAction,
  startCodexBrowserLogin,
  startCodexDeviceLogin,
  startSuperGrokDeviceLogin,
  type PoolAccount,
  type PoolStatus,
  type PoolWindow,
} from "@/lib/endpoints";

export default function SubscriptionsPage(): React.ReactElement {
  const [accounts, setAccounts] = useState<PoolAccount[]>([]);
  const [status, setStatus] = useState<PoolStatus | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [adding, setAdding] = useState(false);
  const [disabled, setDisabled] = useState(false);

  const reload = useCallback((): void => {
    listPoolAccounts()
      .then((result) => {
        setAccounts(result.accounts);
        setError(undefined);
      })
      .catch((err) => {
        if (err instanceof ApiException && err.status === 404) setDisabled(true);
        else setError((err as Error).message);
      });
  }, []);

  useEffect(() => {
    reload();
    getPoolStatus()
      .then(setStatus)
      .catch(() => undefined);
    const id = setInterval(reload, 15_000);
    return () => clearInterval(id);
  }, [reload]);

  const codex = accounts.filter((a) => a.family === "codex");
  const claude = accounts.filter((a) => a.family === "claude");
  const other = accounts.filter((a) => a.family === null);

  if (disabled) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="pool" title="Subscriptions" />
        <Panel>
          <PanelBody className="text-sm text-bone-500">
            Subscription accounts are switched off on this server (
            <code className="font-mono text-bone-900">MODEL_PROXY_LEGACY_PROVIDERS=off</code>).
          </PanelBody>
        </Panel>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="pool"
        title="Subscriptions"
        actions={
          <Button aria-expanded={adding} onClick={() => setAdding(!adding)}>
            {!adding && <Plus size={16} />}
            {adding ? "Close" : "Add account"}
          </Button>
        }
      />
      {error !== undefined ? <div className="font-mono text-xs text-alert-500">{error}</div> : null}

      <div hidden={!adding}>
        <div className="space-y-5">
          {" "}
          <div className="grid gap-6 xl:grid-cols-2">
            <CodexLogin configured={status?.families.codex ?? null} onAdded={reload} />
            <ClaudeToken configured={status?.families.claude ?? null} onAdded={reload} />
          </div>
          <OtherAccount onAdded={reload} />
        </div>
      </div>
      <AccountGroup
        title="ChatGPT · Codex"
        empty="No ChatGPT accounts yet. Select Add account to sign in."
        accounts={codex}
        onChange={reload}
      />
      <AccountGroup
        title="Claude · Claude Code only"
        empty="No Claude accounts yet. Select Add account to enter a setup token."
        accounts={claude}
        onChange={reload}
      />

      {other.length > 0 ? (
        <AccountGroup title="Other accounts" empty="" accounts={other} onChange={reload} />
      ) : null}

      <details>
        <summary className="cursor-pointer text-sm text-bone-500">Routing and setup</summary>
        <div className="mt-4">
          <SetupNotes />
        </div>
      </details>
    </div>
  );
}

// -- Account list ---------------------------------------------------------------

function AccountGroup({
  title,
  empty,
  accounts,
  onChange,
}: {
  title: string;
  empty: string;
  accounts: PoolAccount[];
  onChange: () => void;
}): React.ReactElement {
  const ready = accounts.filter((a) => a.status === "active" && a.unavailable === null).length;
  return (
    <section className="pt-3">
      <header className="mb-4 flex items-center justify-between">
        <h2 className="text-base font-semibold tracking-tight text-bone-900">{title}</h2>
        <span className="text-[13px] text-bone-300">
          {ready} of {accounts.length} ready
        </span>
      </header>
      <div className="divide-y divide-ink-500 rounded-xl border border-ink-500">
        {accounts.map((account) => (
          <AccountRow key={account.id} account={account} onChange={onChange} />
        ))}
        {accounts.length === 0 ? (
          <PanelBody className="text-sm text-bone-300">{empty}</PanelBody>
        ) : null}
      </div>
    </section>
  );
}

function accountState(account: PoolAccount): { label: string; tone: BadgeTone } {
  if (account.status === "disabled") return { label: "Paused", tone: "muted" };
  if (account.status === "error") return { label: "Needs attention", tone: "danger" };
  if (account.unavailable !== null) return { label: "Cooling down", tone: "warning" };
  return { label: "Ready", tone: "phosphor" };
}

function AccountRow({
  account,
  onChange,
}: {
  account: PoolAccount;
  onChange: () => void;
}): React.ReactElement {
  const [busy, setBusy] = useState<string | undefined>();
  const [note, setNote] = useState<string | undefined>();
  const [priority, setPriority] = useState(String(account.priority));
  const [expanded, setExpanded] = useState(false);
  const state = accountState(account);

  async function run(label: string, action: () => Promise<unknown>): Promise<void> {
    setBusy(label);
    setNote(undefined);
    try {
      await action();
      onChange();
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  }

  async function saveTuning(): Promise<void> {
    const p = Number(priority);
    if (!Number.isInteger(p)) {
      setNote("Priority must be a whole number.");
      return;
    }
    await run("save", () => patchPoolAccount(account.id, { priority: p }));
  }

  const windows = account.usage?.windows ?? [];
  return (
    <div className="space-y-4 p-5 sm:p-6">
      <div className="flex flex-wrap items-center gap-3">
        <span className="break-all text-[15px] font-medium text-bone-900">{account.label}</span>
        <Badge tone={state.tone}>{state.label}</Badge>
        {account.plan_label &&
          !account.label.toLowerCase().includes(account.plan_label.toLowerCase()) && (
            <span className="text-[13px] text-bone-500">{account.plan_label}</span>
          )}
        {account.can_manage && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto px-1"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            Manage <ChevronDown size={14} className={expanded ? "rotate-180" : ""} />
          </Button>
        )}
      </div>

      {account.unavailable !== null ? (
        <div className="text-xs text-warn-500">
          {account.unavailable.reason}
          {account.unavailable.until !== null
            ? ` · back ${relative(account.unavailable.until)}`
            : ""}
        </div>
      ) : null}
      {account.status === "error" && account.last_error !== undefined ? (
        <div className="text-xs text-alert-500">{account.last_error}</div>
      ) : null}

      {windows.length > 0 ? (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-x-8 gap-y-4">
          {windows.map((w) => (
            <WindowBar key={w.id} window={w} />
          ))}
        </div>
      ) : (
        <div className="text-xs text-bone-300">No usage reported yet.</div>
      )}
      {expanded && (
        <div className="space-y-3">
          <div className="break-all text-xs text-bone-500">
            {account.email && account.email + " · "}
            {account.bound_sessions} live sessions
          </div>
          {account.usage !== null ? (
            <div className="text-xs text-bone-300">
              Read {relative(account.usage.observed_at)} from{" "}
              {account.usage.source === "poll" ? "the usage endpoint" : "response headers"}
            </div>
          ) : null}

          {account.can_manage ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-ink-500 pt-3">
              <label
                htmlFor={`priority-${account.id}`}
                className="text-xs text-bone-500"
                title="Higher priority accounts are used first"
              >
                Priority
              </label>
              <Input
                id={`priority-${account.id}`}
                inputMode="numeric"
                className="h-8 w-16 text-center tabular-nums"
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              />
              {priority !== String(account.priority) ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== undefined}
                  onClick={() => void saveTuning()}
                >
                  Save
                </Button>
              ) : null}
              <span className="flex-1" />
              {account.family !== null ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== undefined}
                  onClick={() => void run("usage", () => poolAccountAction(account.id, "usage"))}
                >
                  {busy === "usage" ? "Checking…" : "Check usage"}
                </Button>
              ) : null}
              {account.kind === "oauth" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== undefined}
                  onClick={() =>
                    void run("refresh", () => poolAccountAction(account.id, "refresh"))
                  }
                >
                  {busy === "refresh" ? "Refreshing…" : "Refresh login"}
                </Button>
              ) : null}
              {account.unavailable !== null ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== undefined}
                  onClick={() =>
                    void run("reset", () => poolAccountAction(account.id, "reset-cooldown"))
                  }
                >
                  Reset cooldown
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                disabled={busy !== undefined}
                onClick={() =>
                  void run("toggle", () =>
                    patchPoolAccount(account.id, {
                      status: account.status === "disabled" ? "active" : "disabled",
                    }),
                  )
                }
              >
                {account.status === "disabled" ? "Resume" : "Pause"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-alert-500"
                disabled={busy !== undefined}
                onClick={() => {
                  if (window.confirm(`Remove ${account.label}? Its stored login is deleted.`)) {
                    void run("delete", () => deletePoolAccount(account.id));
                  }
                }}
              >
                Remove
              </Button>
            </div>
          ) : null}
        </div>
      )}
      {note !== undefined ? <div className="text-xs text-alert-500">{note}</div> : null}
    </div>
  );
}

function WindowBar({ window: w }: { window: PoolWindow }): React.ReactElement {
  const used = Math.max(0, Math.min(100, w.used_percent));
  const expired = w.resets_at !== null && Date.parse(w.resets_at) <= Date.now();
  const tone = expired
    ? "bg-ink-300"
    : used >= 100
      ? "bg-alert-500"
      : used >= 80
        ? "bg-warn-500"
        : "bg-phosphor-500";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-1 text-xs">
        <span className="inline-block text-bone-700 first-letter:uppercase">{w.label}</span>
        <span className="text-bone-300">
          {Math.round(used)}% used
          {expired
            ? " · previous window"
            : w.resets_at !== null
              ? ` · resets ${relative(w.resets_at)}`
              : ""}
        </span>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-ink-500"
        role="meter"
        aria-label={`${w.label} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
      >
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${used}%` }} />
      </div>
    </div>
  );
}

// -- Adding accounts ------------------------------------------------------------

function CodexLogin({
  configured,
  onAdded,
}: {
  configured: string | null;
  onAdded: () => void;
}): React.ReactElement {
  const [device, setDevice] = useState<{ code: string; url: string } | undefined>();
  const [browser, setBrowser] = useState<{ url: string } | undefined>();
  const [callback, setCallback] = useState("");
  const [note, setNote] = useState<string | undefined>();
  const abort = useRef<AbortController | undefined>(undefined);

  useEffect(() => () => abort.current?.abort(), []);

  async function deviceLogin(): Promise<void> {
    setNote(undefined);
    setBrowser(undefined);
    try {
      const { flow } = await startCodexDeviceLogin();
      setDevice({ code: flow.user_code, url: flow.verification_url });
      abort.current = new AbortController();
      await pollCodexDeviceLogin(flow.id, abort.current.signal);
      setDevice(undefined);
      setNote("Signed in.");
      onAdded();
    } catch (err) {
      if ((err as Error).name !== "AbortError") setNote((err as Error).message);
      setDevice(undefined);
    }
  }

  async function browserLogin(): Promise<void> {
    setNote(undefined);
    setDevice(undefined);
    try {
      const { flow } = await startCodexBrowserLogin();
      setBrowser({ url: flow.authorize_url });
      window.open(flow.authorize_url, "_blank", "noopener");
    } catch (err) {
      setNote((err as Error).message);
    }
  }

  async function finishBrowser(): Promise<void> {
    try {
      await completeCodexBrowserLogin(callback.trim());
      setBrowser(undefined);
      setCallback("");
      setNote("Signed in.");
      onAdded();
    } catch (err) {
      setNote((err as Error).message);
    }
  }

  async function importLocal(): Promise<void> {
    setNote(undefined);
    try {
      await importLocalCodexLogin();
      setNote(
        "Imported. Sign the local Codex CLI in again so the two don't fight over one rotating refresh token.",
      );
      onAdded();
    } catch (err) {
      setNote((err as Error).message);
    }
  }

  return (
    <Panel title="Add ChatGPT account" subtitle={configured ?? "No Codex provider configured"}>
      <PanelBody className="space-y-4">
        <p className="text-sm text-bone-500">
          Sign in with the ChatGPT account you want to pool. A device code works from anywhere; the
          browser flow redirects to localhost, so paste the final address back here when the proxy
          is remote.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button
            size="sm"
            disabled={configured === null || device !== undefined}
            onClick={() => void deviceLogin()}
          >
            Device code
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={configured === null}
            onClick={() => void browserLogin()}
          >
            Browser login
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={configured === null}
            onClick={() => void importLocal()}
          >
            Import server login
          </Button>
        </div>
        {device !== undefined ? (
          <div className="space-y-2 bg-ink-700 p-4 shadow-edge rounded-lg">
            <div className="text-xs text-bone-300">
              Open{" "}
              <a
                className="text-phosphor-500 underline"
                href={device.url}
                target="_blank"
                rel="noreferrer"
              >
                {device.url}
              </a>{" "}
              and enter
            </div>
            <div className="font-mono text-2xl tracking-[0.3em] text-bone-900">{device.code}</div>
            <div className="text-xs text-bone-300">Waiting for approval…</div>
          </div>
        ) : null}
        {browser !== undefined ? (
          <div className="space-y-2">
            <Label htmlFor="codex-callback" hint="http://localhost:1455/auth/callback?code=…">
              Address after sign-in
            </Label>
            <div className="flex gap-3">
              <Input
                id="codex-callback"
                monospace
                value={callback}
                onChange={(event) => setCallback(event.target.value)}
              />
              <Button
                size="sm"
                disabled={callback.trim() === ""}
                onClick={() => void finishBrowser()}
              >
                Finish
              </Button>
            </div>
          </div>
        ) : null}
        {note !== undefined ? <div className="text-xs text-bone-500">{note}</div> : null}
      </PanelBody>
    </Panel>
  );
}

function ClaudeToken({
  configured,
  onAdded,
}: {
  configured: string | null;
  onAdded: () => void;
}): React.ReactElement {
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");
  const [note, setNote] = useState<string | undefined>();

  async function submit(): Promise<void> {
    setNote(undefined);
    try {
      await addClaudeSetupToken({
        access_token: token.trim(),
        ...(label.trim() !== "" ? { label: label.trim() } : {}),
      });
      setToken("");
      setLabel("");
      setNote("Added.");
      onAdded();
    } catch (err) {
      setNote((err as Error).message);
    }
  }

  return (
    <Panel
      title="Add Claude account"
      subtitle={configured ?? "no claude-subscription provider configured"}
    >
      <PanelBody className="space-y-4">
        <p className="text-sm text-bone-500">
          On a machine signed in to the Claude account, run{" "}
          <code className="font-mono text-bone-900">claude setup-token</code> and paste the token it
          prints. Claude accounts only serve requests that come from Claude Code.
        </p>
        <div>
          <Label htmlFor="claude-token" hint="sk-ant-oat…">
            Setup token
          </Label>
          <Input
            id="claude-token"
            type="password"
            autoComplete="off"
            monospace
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <Label htmlFor="claude-label">Label</Label>
            <Input
              id="claude-label"
              placeholder="Claude subscription"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
        </div>
        <p className="text-xs text-bone-300">
          The plan and its usage bars are read from Anthropic once the account is added.
        </p>
        <Button
          size="sm"
          disabled={configured === null || token.trim() === ""}
          onClick={() => void submit()}
        >
          Add account
        </Button>
        {note !== undefined ? <div className="text-xs text-bone-500">{note}</div> : null}
      </PanelBody>
    </Panel>
  );
}

function OtherAccount({ onAdded }: { onAdded: () => void }): React.ReactElement {
  const [device, setDevice] = useState<{ code: string; url: string } | undefined>();
  const [provider, setProvider] = useState("");
  const [token, setToken] = useState("");
  const [note, setNote] = useState<string | undefined>();
  const abort = useRef<AbortController | undefined>(undefined);

  useEffect(() => () => abort.current?.abort(), []);

  async function superGrok(): Promise<void> {
    setNote(undefined);
    try {
      const { flow } = await startSuperGrokDeviceLogin();
      setDevice({ code: flow.user_code, url: flow.verification_url });
      abort.current = new AbortController();
      await pollSuperGrokDeviceLogin(flow.id, abort.current.signal);
      setNote("Signed in.");
      onAdded();
    } catch (err) {
      if ((err as Error).name !== "AbortError") setNote((err as Error).message);
    } finally {
      setDevice(undefined);
    }
  }

  async function attach(): Promise<void> {
    setNote(undefined);
    try {
      await attachProviderToken({ provider: provider.trim(), access_token: token.trim() });
      setToken("");
      setNote("Attached.");
      onAdded();
    } catch (err) {
      setNote((err as Error).message);
    }
  }

  return (
    <Panel title="Other accounts" subtitle="SuperGrok · provider tokens">
      <PanelBody className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="outline"
            disabled={device !== undefined}
            onClick={() => void superGrok()}
          >
            Connect SuperGrok
          </Button>
          {device !== undefined ? (
            <span className="text-xs text-bone-500">
              Open{" "}
              <a
                className="text-phosphor-500 underline"
                href={device.url}
                target="_blank"
                rel="noreferrer"
              >
                {device.url}
              </a>{" "}
              and enter <span className="tracking-[0.2em] text-bone-900">{device.code}</span> ·
              waiting…
            </span>
          ) : null}
        </div>
        <div className="grid gap-4 md:grid-cols-[1fr_2fr_auto] md:items-end">
          <div>
            <Label htmlFor="token-provider">Provider</Label>
            <Input
              id="token-provider"
              monospace
              placeholder="supergrok"
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="token-value">Access token</Label>
            <Input
              id="token-value"
              type="password"
              autoComplete="off"
              monospace
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </div>
          <Button
            size="sm"
            disabled={provider.trim() === "" || token.trim() === ""}
            onClick={() => void attach()}
          >
            Attach
          </Button>
        </div>
        {note !== undefined ? <div className="text-xs text-bone-500">{note}</div> : null}
      </PanelBody>
    </Panel>
  );
}

function SetupNotes(): React.ReactElement {
  const origin = typeof window === "undefined" ? "https://your-proxy" : window.location.origin;
  return (
    <Panel title="Using the pool">
      <PanelBody className="space-y-3 text-sm text-bone-500">
        <p>
          Route a logical model to the <code className="font-mono text-bone-900">codex</code> or{" "}
          <code className="font-mono text-bone-900">claude-subscription</code> provider on the
          Models page. Name Claude routes after the model ids Claude Code sends (for example{" "}
          <code className="font-mono text-bone-900">claude-opus-5-5</code>).
        </p>
        <p>Point Claude Code at the proxy with your own proxy key:</p>
        <pre className="overflow-x-auto bg-ink-700 p-4 font-mono text-xs text-bone-900 shadow-edge rounded-lg">
          {`export ANTHROPIC_BASE_URL=${origin}\nexport ANTHROPIC_AUTH_TOKEN=<your proxy API key>`}
        </pre>
        <p>
          Accounts are private: only the person who attached one can route through it, and nobody,
          admins included, can read its login back.
        </p>
      </PanelBody>
    </Panel>
  );
}

function relative(iso: string): string {
  const deltaMs = Date.parse(iso) - Date.now();
  if (!Number.isFinite(deltaMs)) return iso;
  const abs = Math.abs(deltaMs);
  const minutes = Math.round(abs / 60_000);
  const text =
    minutes < 1
      ? "now"
      : minutes < 60
        ? `${minutes}m`
        : minutes < 48 * 60
          ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
          : `${Math.round(minutes / 1440)}d`;
  if (text === "now") return "just now";
  return deltaMs >= 0 ? `in ${text}` : `${text} ago`;
}
