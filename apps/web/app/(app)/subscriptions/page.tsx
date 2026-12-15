"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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

const WINDOW_LABELS: Record<string, string> = {
  "5h": "5-hour",
  "7d": "weekly",
  "7d_opus": "weekly · opus",
  "7d_sonnet": "weekly · sonnet",
};

const CLAUDE_PLANS = [
  { label: "Pro", weight: 1 },
  { label: "Max 5x", weight: 5 },
  { label: "Max 20x", weight: 20 },
] as const;

export default function SubscriptionsPage(): React.ReactElement {
  const [accounts, setAccounts] = useState<PoolAccount[]>([]);
  const [status, setStatus] = useState<PoolStatus | undefined>();
  const [error, setError] = useState<string | undefined>();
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
        description="Your own ChatGPT and Claude subscriptions, pooled for your own traffic. Requests go to the account whose weekly window resets soonest, stay on one account per conversation, and move on when a limit is hit."
      />
      {error !== undefined ? <div className="font-mono text-xs text-alert-500">{error}</div> : null}

      <AccountGroup
        title="chatgpt · codex"
        empty="No ChatGPT accounts yet. Sign in below."
        accounts={codex}
        onChange={reload}
      />
      <AccountGroup
        title="claude · claude code only"
        empty="No Claude accounts yet. Paste a setup token below."
        accounts={claude}
        onChange={reload}
      />

      {other.length > 0 ? (
        <AccountGroup title="other accounts" empty="" accounts={other} onChange={reload} />
      ) : null}

      <div className="grid gap-6 xl:grid-cols-2">
        <CodexLogin configured={status?.families.codex ?? null} onAdded={reload} />
        <ClaudeToken configured={status?.families.claude ?? null} onAdded={reload} />
      </div>
      <OtherAccount onAdded={reload} />

      <SetupNotes />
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
    <Panel
      title={title}
      subtitle={accounts.length > 0 ? `${ready}/${accounts.length} ready` : undefined}
      bodyClassName="divide-y divide-ink-500"
    >
      {accounts.map((account) => (
        <AccountRow key={account.id} account={account} onChange={onChange} />
      ))}
      {accounts.length === 0 ? (
        <PanelBody className="text-sm text-bone-300">{empty}</PanelBody>
      ) : null}
    </Panel>
  );
}

function accountState(account: PoolAccount): { label: string; tone: BadgeTone } {
  if (account.status === "disabled") return { label: "paused", tone: "muted" };
  if (account.status === "error") return { label: "needs attention", tone: "danger" };
  if (account.unavailable !== null) return { label: "benched", tone: "warning" };
  return { label: "ready", tone: "phosphor" };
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
  const [weight, setWeight] = useState(
    account.plan_weight_override !== null ? String(account.plan_weight_override) : "",
  );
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
    const w = weight.trim() === "" ? null : Number(weight);
    if (!Number.isInteger(p) || (w !== null && !(w > 0))) {
      setNote(
        "Priority must be a whole number; weight must be positive (or blank for the plan default).",
      );
      return;
    }
    await run("save", () => patchPoolAccount(account.id, { priority: p, plan_weight: w }));
  }

  const windows = account.usage?.windows ?? [];
  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono text-sm text-bone-900">{account.label}</span>
        <Badge tone={state.tone}>{state.label}</Badge>
        {account.plan !== undefined ? <Badge tone="bone">{account.plan}</Badge> : null}
        <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">
          weight {account.plan_weight} · priority {account.priority}
          {account.bound_sessions > 0
            ? ` · ${account.bound_sessions} live session${account.bound_sessions === 1 ? "" : "s"}`
            : ""}
          {account.email !== undefined ? ` · ${account.email}` : ""}
        </span>
      </div>

      {account.unavailable !== null ? (
        <div className="font-mono text-[11px] text-[#FFB627]">
          {account.unavailable.reason}
          {account.unavailable.until !== null
            ? ` · back ${relative(account.unavailable.until)}`
            : ""}
        </div>
      ) : null}
      {account.status === "error" && account.last_error !== undefined ? (
        <div className="font-mono text-[11px] text-alert-500">{account.last_error}</div>
      ) : null}

      {windows.length > 0 ? (
        <div className="grid gap-3 md:grid-cols-2">
          {windows.map((w) => (
            <WindowBar key={w.id} window={w} />
          ))}
        </div>
      ) : (
        <div className="font-mono text-[11px] text-bone-300">
          No usage reading yet.{" "}
          {account.family === "codex"
            ? "Check usage, or send a request."
            : "It appears after the next Claude Code request."}
        </div>
      )}
      {account.usage !== null ? (
        <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">
          read {relative(account.usage.observed_at)} from{" "}
          {account.usage.source === "poll" ? "usage endpoint" : "response headers"}
        </div>
      ) : null}

      {account.can_manage ? (
        <div className="flex flex-wrap items-end gap-3 border-t border-ink-500 pt-4">
          <div className="w-[14ch]">
            <Label htmlFor={`priority-${account.id}`} hint="higher first">
              Priority
            </Label>
            <Input
              id={`priority-${account.id}`}
              monospace
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </div>
          <div className="w-[14ch]">
            <Label htmlFor={`weight-${account.id}`} hint="blank = plan">
              Weight
            </Label>
            <Input
              id={`weight-${account.id}`}
              monospace
              placeholder={String(account.plan_weight)}
              value={weight}
              onChange={(event) => setWeight(event.target.value)}
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== undefined}
            onClick={() => void saveTuning()}
          >
            save
          </Button>
          <span className="flex-1" />
          {account.family === "codex" ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== undefined}
              onClick={() => void run("usage", () => poolAccountAction(account.id, "usage"))}
            >
              {busy === "usage" ? "checking…" : "check usage"}
            </Button>
          ) : null}
          {account.kind === "oauth" ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== undefined}
              onClick={() => void run("refresh", () => poolAccountAction(account.id, "refresh"))}
            >
              {busy === "refresh" ? "refreshing…" : "refresh login"}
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
              unbench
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
            {account.status === "disabled" ? "resume" : "pause"}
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
            remove
          </Button>
        </div>
      ) : null}
      {note !== undefined ? (
        <div className="font-mono text-[11px] text-alert-500">{note}</div>
      ) : null}
    </div>
  );
}

function WindowBar({ window: w }: { window: PoolWindow }): React.ReactElement {
  const used = Math.max(0, Math.min(100, w.used_percent));
  const tone = used >= 100 ? "bg-alert-500" : used >= 80 ? "bg-[#FFB627]" : "bg-phosphor-500";
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between font-mono text-[10px] uppercase tracking-[0.16em]">
        <span className="text-bone-700">{WINDOW_LABELS[w.id] ?? w.id}</span>
        <span className="text-bone-300">
          {Math.round(100 - used)}% left
          {w.resets_at !== null ? ` · resets ${relative(w.resets_at)}` : ""}
        </span>
      </div>
      <div
        className="h-1.5 w-full bg-ink-500"
        role="meter"
        aria-label={`${WINDOW_LABELS[w.id] ?? w.id} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used}
      >
        <div className={`h-full ${tone}`} style={{ width: `${used}%` }} />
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
    <Panel title="add chatgpt account" subtitle={configured ?? "no codex provider configured"}>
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
            device code
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={configured === null}
            onClick={() => void browserLogin()}
          >
            browser login
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={configured === null}
            onClick={() => void importLocal()}
          >
            import server login
          </Button>
        </div>
        {device !== undefined ? (
          <div className="space-y-2 bg-ink-700 p-4 shadow-edge">
            <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">
              open{" "}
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
            <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">
              waiting for approval…
            </div>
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
                finish
              </Button>
            </div>
          </div>
        ) : null}
        {note !== undefined ? (
          <div className="font-mono text-[11px] text-bone-500">{note}</div>
        ) : null}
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
  const [weight, setWeight] = useState<number>(5);
  const [note, setNote] = useState<string | undefined>();

  async function submit(): Promise<void> {
    setNote(undefined);
    try {
      await addClaudeSetupToken({
        access_token: token.trim(),
        ...(label.trim() !== "" ? { label: label.trim() } : {}),
        plan_weight: weight,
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
      title="add claude account"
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
          <div>
            <Label htmlFor="claude-plan">Plan</Label>
            <div id="claude-plan" className="flex gap-2 pt-1" role="radiogroup">
              {CLAUDE_PLANS.map((plan) => (
                <Button
                  key={plan.label}
                  size="sm"
                  variant={weight === plan.weight ? "primary" : "outline"}
                  role="radio"
                  aria-checked={weight === plan.weight}
                  onClick={() => setWeight(plan.weight)}
                >
                  {plan.label}
                </Button>
              ))}
            </div>
          </div>
        </div>
        <Button
          size="sm"
          disabled={configured === null || token.trim() === ""}
          onClick={() => void submit()}
        >
          add account
        </Button>
        {note !== undefined ? (
          <div className="font-mono text-[11px] text-bone-500">{note}</div>
        ) : null}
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
    <Panel title="other accounts" subtitle="supergrok · provider tokens">
      <PanelBody className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="outline"
            disabled={device !== undefined}
            onClick={() => void superGrok()}
          >
            connect supergrok
          </Button>
          {device !== undefined ? (
            <span className="font-mono text-[11px] text-bone-500">
              open{" "}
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
            attach
          </Button>
        </div>
        {note !== undefined ? (
          <div className="font-mono text-[11px] text-bone-500">{note}</div>
        ) : null}
      </PanelBody>
    </Panel>
  );
}

function SetupNotes(): React.ReactElement {
  const origin = typeof window === "undefined" ? "https://your-proxy" : window.location.origin;
  return (
    <Panel title="using the pool">
      <PanelBody className="space-y-3 text-sm text-bone-500">
        <p>
          Route a logical model to the <code className="font-mono text-bone-900">codex</code> or{" "}
          <code className="font-mono text-bone-900">claude-subscription</code> provider on the
          Models page. Name Claude routes after the model ids Claude Code sends (for example{" "}
          <code className="font-mono text-bone-900">claude-opus-5-5</code>).
        </p>
        <p>Point Claude Code at the proxy with your own proxy key:</p>
        <pre className="overflow-x-auto bg-ink-700 p-4 font-mono text-xs text-bone-900 shadow-edge">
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
