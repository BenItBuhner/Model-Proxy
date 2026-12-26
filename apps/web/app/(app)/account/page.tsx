"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { formatCount, formatLimit, formatPercent, formatUsd, formatUsdLimit } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { KV, MetricCard } from "@/components/ui/metric-card";
import { StatusDot } from "@/components/ui/badge";
import { ConnectionExample, CopyButton } from "@/components/connection-example";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Panel, PanelBody } from "@/components/ui/panel";

import {
  createUserApiKey,
  deleteUserApiKey,
  getCurrentUserAnalytics,
  getCurrentUserLimits,
  getMe,
  listAvailableModels,
  listUserApiKeys,
  type AnalyticsSummary,
  type PrincipalInfo,
  type UserApiKeySummary,
  type UserLimits,
} from "@/lib/endpoints";

export default function AccountPage(): React.ReactElement {
  return <AccountBody />;
}

function AccountBody(): React.ReactElement {
  const [principal, setPrincipal] = useState<PrincipalInfo | undefined>();
  const [analytics, setAnalytics] = useState<AnalyticsSummary | undefined>();
  const [limits, setLimits] = useState<UserLimits | undefined>();
  const [models, setModels] = useState<string[]>([]);
  const [keys, setKeys] = useState<UserApiKeySummary[] | undefined>(undefined);
  const [keysError, setKeysError] = useState<string | undefined>(undefined);
  const [label, setLabel] = useState("Default key");
  const [freshKey, setFreshKey] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busyKeyId, setBusyKeyId] = useState<string | undefined>();

  const reloadKeys = useCallback((): void => {
    listUserApiKeys()
      .then((result) => {
        setKeys(result.keys);
        setKeysError(undefined);
      })
      .catch((err) => {
        setKeys(undefined);
        setKeysError((err as Error).message);
      });
  }, []);

  const load = useCallback((): void => {
    void Promise.allSettled([
      getMe(),
      getCurrentUserAnalytics(),
      getCurrentUserLimits(),
      listAvailableModels(),
    ]).then(([me, analyticsResult, limitsResult, modelsResult]) => {
      if (me.status === "fulfilled") {
        setPrincipal(me.value.principal);
        setError(undefined);
      }
      if (analyticsResult.status === "fulfilled") setAnalytics(analyticsResult.value.summary);
      if (limitsResult.status === "fulfilled") setLimits(limitsResult.value.limits);
      if (modelsResult.status === "fulfilled") {
        setModels(
          modelsResult.value.data.map((model) => model.id).sort((a, b) => a.localeCompare(b)),
        );
      }
      if (me.status === "rejected") {
        setError((me.reason as Error).message);
      }
    });
    reloadKeys();
  }, [reloadKeys]);

  const [section, setSection] = useState("API keys");
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [load]);

  const generate = async (): Promise<void> => {
    setError(undefined);
    try {
      setSaving(true);
      const result = await createUserApiKey(label.trim());
      setCreating(false);
      setLabel("Default key");
      setFreshKey(result.api_key.key);
      reloadKeys();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async (key: UserApiKeySummary): Promise<void> => {
    if (
      !window.confirm(
        `Delete API key "${key.label ?? key.keyPrefix}"? It will stop working immediately.`,
      )
    )
      return;
    setError(undefined);
    setBusyKeyId(key.id);
    try {
      await deleteUserApiKey(key.id);
      reloadKeys();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKeyId(undefined);
    }
  };

  const cacheRate =
    analytics !== undefined && analytics.completedRequests > 0
      ? analytics.cacheHits / analytics.completedRequests
      : undefined;

  return (
    <div className="mx-auto max-w-[920px] space-y-8">
      <PageHeader
        title="Account"
        actions={
          section === "API keys" && !creating && !freshKey ? (
            <Button onClick={() => setCreating(true)}>
              <Plus size={16} />
              New key
            </Button>
          ) : undefined
        }
      />
      <div className="flex gap-6 border-b border-ink-500">
        {["API keys", "Models", "Profile & limits"].map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={section === name}
            onClick={() => setSection(name)}
            className="border-b-2 border-transparent pb-3 text-sm font-medium text-bone-300 hover:text-bone-900 aria-pressed:border-phosphor-500 aria-pressed:text-bone-900"
          >
            {name}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-alert-500">
          {error}
        </p>
      )}
      {section === "API keys" ? (
        <>
          {creating && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void generate();
              }}
            >
              <div className="min-w-40 flex-1">
                <Label htmlFor="key-label">Key label</Label>
                <Input
                  id="key-label"
                  required
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <Button disabled={saving || !label.trim()}>Generate key</Button>
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => setCreating(false)}
              >
                Cancel
              </Button>
            </form>
          )}
          {freshKey && (
            <div role="status" className="space-y-3 rounded-xl bg-phosphor-50 p-5">
              <p className="font-medium">Save this key now. You won’t see it again.</p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="select-all break-all text-xs">{freshKey}</code>
                <CopyButton value={freshKey} label="Copy new key" />
                <Button size="sm" onClick={() => setFreshKey(undefined)}>
                  Done
                </Button>
              </div>
            </div>
          )}
          <section aria-label="API keys" className="divide-y divide-ink-500">
            {keysError ? (
              <p role="alert">{keysError}</p>
            ) : keys === undefined ? (
              <p>Loading keys…</p>
            ) : keys.length === 0 ? (
              <p className="py-5 text-bone-500">Create your first key to connect a client.</p>
            ) : (
              keys.map((key) => (
                <div key={key.id} className="flex items-center gap-3 py-4 sm:gap-5">
                  <div className="hidden h-10 w-10 shrink-0 place-items-center rounded-xl bg-ink-700 sm:grid">
                    <KeyRound size={18} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="break-words font-medium text-bone-900">
                      {key.label ?? "Untitled key"}
                    </div>
                    <code className="break-all text-xs text-bone-500">
                      {key.keyPrefix}…{key.keyLastFour}
                    </code>
                    <div className="mt-1 text-xs text-bone-300 sm:hidden">
                      {key.lastUsedAt
                        ? "Last used " + new Date(key.lastUsedAt).toLocaleDateString()
                        : "Never used"}
                    </div>
                  </div>
                  <span className="flex items-center gap-2 text-[13px] capitalize">
                    <StatusDot tone={key.status === "active" ? "phosphor" : "muted"} />
                    {key.status}
                  </span>
                  <span className="hidden min-w-36 text-right text-[13px] text-bone-300 sm:block">
                    {key.lastUsedAt
                      ? "Last used " + new Date(key.lastUsedAt).toLocaleDateString()
                      : "Never used"}
                  </span>
                  <Button
                    variant="ghost"
                    aria-label={"Delete " + (key.label ?? key.keyPrefix)}
                    title="Delete key"
                    className="px-2 hover:text-alert-500"
                    disabled={busyKeyId !== undefined}
                    onClick={() => void removeKey(key)}
                  >
                    <Trash2 size={16} />
                  </Button>
                </div>
              ))
            )}
          </section>
          <div className="border-t border-ink-500 pt-8">
            <ConnectionExample />
          </div>
        </>
      ) : section === "Models" ? (
        <section className="divide-y divide-ink-500">
          {models.length === 0 ? (
            <p>No models assigned.</p>
          ) : (
            models.map((id) => (
              <div key={id} className="flex items-center justify-between gap-3 py-3">
                <code className="break-all text-sm">{id}</code>
                <CopyButton value={id} label={"Copy " + id} />
              </div>
            ))
          )}
        </section>
      ) : (
        <>
          <div className="grid gap-5 md:grid-cols-2">
            <Panel title="Profile" accent>
              <PanelBody className="space-y-3">
                <KV label="Email" value={principal?.email ?? "legacy owner session"} />
                <KV label="Role" value={principal?.role ?? "unknown"} />
                <KV
                  label="Completion logging"
                  value={principal?.completionLoggingEnabled ? "Enabled" : "Disabled"}
                />
                <div className="hairline" />
                <div className="text-xs">
                  <Link href="/usage" className="text-phosphor-500 hover:text-phosphor-400">
                    Open usage dashboard →
                  </Link>
                </div>
              </PanelBody>
            </Panel>
            <Panel title="Limits">
              <PanelBody className="space-y-3">
                <KV label="Requests / minute" value={formatLimit(limits?.requestsPerMinute)} />
                <KV label="Requests / day" value={formatLimit(limits?.requestsPerDay)} />
                <KV label="Tokens / day" value={formatLimit(limits?.tokensPerDay)} />
                <KV label="Cost / day" value={formatUsdLimit(limits?.costUsdPerDay)} />
                <KV label="Concurrent" value={formatLimit(limits?.concurrentRequests)} />
              </PanelBody>
            </Panel>
          </div>
          <h2 className="text-lg font-semibold">Lifetime usage</h2>
          <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-2">
            <MetricCard
              label="Requests"
              value={analytics !== undefined ? formatCount(analytics.totalRequests) : "…"}
              sublabel={
                analytics !== undefined
                  ? `${analytics.activeRequests} running · ${formatCount(analytics.failedRequests)} failed`
                  : undefined
              }
            />
            <MetricCard
              label="Tokens"
              value={analytics !== undefined ? formatCount(analytics.totalTokens) : "…"}
              sublabel={
                analytics !== undefined
                  ? `in ${formatCount(analytics.promptTokens)} · out ${formatCount(analytics.completionTokens)}`
                  : undefined
              }
            />
            <MetricCard
              label="Cache hit rate"
              value={analytics !== undefined ? formatPercent(cacheRate) : "…"}
              sublabel={
                analytics !== undefined
                  ? `${formatCount(analytics.cacheHits)} hits · ${formatCount(analytics.matchedTokens)} matched`
                  : undefined
              }
            />
            <MetricCard
              label="Saved"
              value={analytics !== undefined ? formatUsd(analytics.savedCostUsd) : "…"}
              sublabel={
                analytics !== undefined
                  ? `${formatUsd(analytics.userCostUsd)} spend · ${formatUsd(analytics.typicalCostUsd)} typical`
                  : undefined
              }
            />
          </div>
        </>
      )}
    </div>
  );
}
