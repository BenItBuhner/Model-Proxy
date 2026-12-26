"use client";

import { useCallback, useEffect, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Panel, PanelBody } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Badge, StatusDot } from "@/components/ui/badge";
import { Table, Thead, Tr, Th, Td, EmptyRow } from "@/components/ui/table";
import {
  createPrivacyRule,
  deletePrivacyRules,
  getPrivacyModels,
  getPrivacyPolicy,
  getPrivacyStatus,
  reloadPrivacy,
  testPrivacy,
  updatePrivacyModel,
  updatePrivacyPolicy,
  type PrivacyModelOverride,
  type PrivacyStatus,
  type PrivacyTestResult,
} from "@/lib/privacy-api";

export default function PrivacyPage(): React.ReactElement {
  return <PrivacyBody />;
}

function Metric({ label, value }: { label: string; value: number }): React.ReactElement {
  return (
    <div className="bg-ink-900 px-3 py-2 shadow-edge">
      <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">{label}</div>
      <div className="mt-1 font-mono text-[18px] text-bone-900">{value}</div>
    </div>
  );
}

function TopCounts({
  title,
  counts,
}: {
  title: string;
  counts: Record<string, number>;
}): React.ReactElement {
  const entries = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  return (
    <div className="bg-ink-900 px-3 py-2 shadow-edge">
      <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">{title}</div>
      {entries.length === 0 ? (
        <div className="mt-1 font-mono text-[11px] text-bone-500">—</div>
      ) : (
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-bone-500">
          {entries.map(([key, count]) => (
            <span key={key}>
              {key} · {count}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function PrivacyBody(): React.ReactElement {
  const [status, setStatus] = useState<PrivacyStatus | undefined>(undefined);
  const [policy, setPolicy] = useState<Record<string, unknown>>({});
  const [mode, setMode] = useState<"off" | "audit" | "enforce">("off");
  const [profile, setProfile] = useState<"fast" | "balanced" | "strict">("balanced");
  const [policyDirty, setPolicyDirty] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [ruleId, setRuleId] = useState("");
  const [ruleKind, setRuleKind] = useState("custom");
  const [ruleValues, setRuleValues] = useState("");
  const [ruleAction, setRuleAction] = useState("vault");
  const [testText, setTestText] = useState("");
  const [testResult, setTestResult] = useState<PrivacyTestResult | undefined>(undefined);
  const [testBusy, setTestBusy] = useState(false);
  const [toolPolicyText, setToolPolicyText] = useState("{}");
  const [toolPolicyDirty, setToolPolicyDirty] = useState(false);
  const [models, setModels] = useState<PrivacyModelOverride[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [modelPrivacyText, setModelPrivacyText] = useState("{}");
  const [modelPrivacyDirty, setModelPrivacyDirty] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [nextStatus, nextPolicy, nextModelsResponse] = await Promise.all([
        getPrivacyStatus(),
        getPrivacyPolicy(),
        getPrivacyModels(),
      ]);
      setStatus(nextStatus);
      setPolicy(nextPolicy.policy);
      if (!policyDirty) {
        setMode(nextStatus.mode);
        setProfile(nextStatus.profile);
      }
      if (!toolPolicyDirty) {
        const toolPolicy = (nextPolicy.policy as Record<string, unknown>)["tool_policy"];
        setToolPolicyText(JSON.stringify(toolPolicy ?? {}, null, 2));
      }
      const nextModels = nextModelsResponse.models;
      setModels(nextModels);
      const activeName = selectedModel.length > 0 ? selectedModel : (nextModels[0]?.name ?? "");
      if (selectedModel.length === 0 && activeName.length > 0) setSelectedModel(activeName);
      if (!modelPrivacyDirty) {
        const active = nextModels.find((model) => model.name === activeName);
        setModelPrivacyText(JSON.stringify(active?.privacy ?? {}, null, 2));
      }
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [toolPolicyDirty, selectedModel, modelPrivacyDirty, policyDirty]);

  useEffect(() => {
    void reload();
    const id = window.setInterval(() => void reload(), 5000);
    return () => window.clearInterval(id);
  }, [reload]);

  async function savePolicy(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const next = { ...policy, mode, profile };
      await updatePrivacyPolicy(next);
      setPolicyDirty(false);
      setNotice("Privacy policy saved.");
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveToolPolicy(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const parsed = JSON.parse(toolPolicyText) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Tool policy must be a JSON object.");
      }
      await updatePrivacyPolicy({ ...policy, tool_policy: parsed });
      setToolPolicyDirty(false);
      setNotice("Tool policy saved.");
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveModelPrivacy(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      if (selectedModel.length === 0) throw new Error("Select a model first.");
      const parsed = JSON.parse(modelPrivacyText) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Model privacy override must be a JSON object.");
      }
      await updatePrivacyModel(selectedModel, parsed as Record<string, unknown>);
      setModelPrivacyDirty(false);
      setNotice(`Privacy override saved for ${selectedModel}.`);
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function addLiteralRule(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const values = ruleValues
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      if (ruleId.trim().length === 0 || values.length === 0) {
        throw new Error("Rule id and at least one value are required.");
      }
      await createPrivacyRule({
        id: ruleId.trim(),
        type: "literal",
        kind: ruleKind.trim() || "custom",
        values,
        action: ruleAction,
      });
      setRuleId("");
      setRuleValues("");
      setNotice("Literal rule saved (values sealed at rest and never returned by the API).");
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function clearCustomRules(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await deletePrivacyRules();
      setNotice("Custom privacy rules cleared.");
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function reloadConfig(): Promise<void> {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await reloadPrivacy();
      setNotice("Privacy configuration reloaded.");
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runTest(): Promise<void> {
    setTestBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await testPrivacy({
        text: testText,
        ...(mode !== "off" ? { mode } : {}),
      });
      setTestResult(result);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTestBusy(false);
    }
  }

  const modeTone =
    status?.mode === "enforce" ? "phosphor" : status?.mode === "audit" ? "warning" : "muted";

  return (
    <>
      <PageHeader
        eyebrow="security"
        title="Privacy Shield"
        description="Optional PII and secret firewall for inbound prompts, outbound responses, tool calls, and stored logs."
        actions={
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void reload()}>
              refresh
            </Button>
            <Button variant="outline" onClick={() => void reloadConfig()} disabled={busy}>
              reload config
            </Button>
          </div>
        }
      />

      {error !== undefined ? (
        <div className="mb-6 flex items-center gap-3 bg-[rgba(255,59,48,0.08)] px-4 py-3 font-mono text-[11px] shadow-[inset_0_0_0_1px_rgba(255,59,48,0.3)]">
          <StatusDot tone="danger" />
          <span className="text-alert-500">{error}</span>
        </div>
      ) : null}
      {notice !== undefined ? (
        <div className="mb-6 flex items-center gap-3 bg-[rgba(48,209,88,0.08)] px-4 py-3 font-mono text-[11px] shadow-[inset_0_0_0_1px_rgba(48,209,88,0.3)]">
          <StatusDot tone="phosphor" />
          <span>{notice}</span>
        </div>
      ) : null}

      <Panel title="overview" accent className="mb-5">
        <PanelBody className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Metric label="requests" value={status?.metrics.requests.total ?? 0} />
            <Metric label="findings" value={status?.metrics.findings.total ?? 0} />
            <Metric label="blocked requests" value={status?.metrics.blocked.requests ?? 0} />
            <Metric label="blocked tool calls" value={status?.metrics.blocked.toolCalls ?? 0} />
            <Metric label="rehydrations" value={status?.metrics.rehydrations.total ?? 0} />
            <Metric label="storage redactions" value={status?.metrics.storageRedactions ?? 0} />
            <Metric label="classifier calls" value={status?.metrics.classifier.calls ?? 0} />
            <Metric label="classifier timeouts" value={status?.metrics.classifier.timeouts ?? 0} />
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <TopCounts title="findings by kind" counts={status?.metrics.findings.byKind ?? {}} />
            <TopCounts
              title="findings by action"
              counts={status?.metrics.findings.byAction ?? {}}
            />
          </div>
          <div className="grid gap-3 font-mono text-[11px] text-bone-500 md:grid-cols-4">
            <div>latency p50 · {status?.metrics.latency.p50Ms ?? 0} ms</div>
            <div>latency p95 · {status?.metrics.latency.p95Ms ?? 0} ms</div>
            <div>inbound p95 · {status?.metrics.stages.inbound.p95Ms ?? 0} ms</div>
            <div>
              vault · {status?.metrics.vault.entries ?? 0} entries (max{" "}
              {status?.metrics.vault.maxEntries ?? 0})
            </div>
          </div>
        </PanelBody>
      </Panel>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <Panel title="policy" accent>
          <PanelBody className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={modeTone}>{status?.mode ?? "off"}</Badge>
              <Badge tone="muted">{status?.profile ?? "balanced"}</Badge>
              <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-bone-500">
                config {status?.version ?? "—"}
              </span>
            </div>
            <div>
              <Label htmlFor="privacy-mode">Mode</Label>
              <select
                id="privacy-mode"
                className="mt-1 w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
                value={mode}
                onChange={(event) => {
                  setMode(event.target.value as "off" | "audit" | "enforce");
                  setPolicyDirty(true);
                }}
              >
                <option value="off">off</option>
                <option value="audit">audit</option>
                <option value="enforce">enforce</option>
              </select>
            </div>
            <div>
              <Label htmlFor="privacy-profile">Profile</Label>
              <select
                id="privacy-profile"
                className="mt-1 w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
                value={profile}
                onChange={(event) => {
                  setProfile(event.target.value as "fast" | "balanced" | "strict");
                  setPolicyDirty(true);
                }}
              >
                <option value="fast">fast</option>
                <option value="balanced">balanced</option>
                <option value="strict">strict</option>
              </select>
            </div>
            <Button onClick={() => void savePolicy()} disabled={busy}>
              save policy
            </Button>
            <div className="grid grid-cols-2 gap-3 font-mono text-[11px] text-bone-500">
              <div>rules · {status?.rule_counts.total ?? 0}</div>
              <div>regex compiled · {status?.rule_counts.regex_compiled ?? 0}</div>
              <div>literal patterns · {status?.rule_counts.literal_patterns ?? 0}</div>
              <div>command rules · {status?.rule_counts.command ?? 0}</div>
              <div>vault · {status?.vault.backend ?? "memory"}</div>
              <div>classifier · {status?.classifier.enabled ? status.classifier.model : "off"}</div>
            </div>
            {status !== undefined && status.errors.length > 0 ? (
              <div className="space-y-1 bg-[rgba(255,159,10,0.08)] p-3 font-mono text-[11px] text-[#FFB627]">
                {status.errors.slice(0, 5).map((entry, index) => (
                  <div key={index}>{entry}</div>
                ))}
              </div>
            ) : null}
          </PanelBody>
        </Panel>

        <Panel title="add sealed literal rule" accent>
          <PanelBody className="space-y-4">
            <div className="grid gap-3 md:grid-cols-3">
              <div>
                <Label htmlFor="rule-id">Rule id</Label>
                <Input
                  id="rule-id"
                  value={ruleId}
                  onChange={(event) => setRuleId(event.target.value)}
                  monospace
                />
              </div>
              <div>
                <Label htmlFor="rule-kind">Kind</Label>
                <Input
                  id="rule-kind"
                  value={ruleKind}
                  onChange={(event) => setRuleKind(event.target.value)}
                  monospace
                />
              </div>
              <div>
                <Label htmlFor="rule-action">Action</Label>
                <select
                  id="rule-action"
                  className="mt-1 w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
                  value={ruleAction}
                  onChange={(event) => setRuleAction(event.target.value)}
                >
                  <option value="vault">vault</option>
                  <option value="surrogate">surrogate</option>
                  <option value="redact">redact</option>
                  <option value="block">block</option>
                  <option value="audit">audit</option>
                </select>
              </div>
            </div>
            <div>
              <Label htmlFor="rule-values" hint="one per line; sealed at rest">
                Literal values
              </Label>
              <textarea
                id="rule-values"
                className="mt-1 min-h-[96px] w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
                value={ruleValues}
                onChange={(event) => setRuleValues(event.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button onClick={() => void addLiteralRule()} disabled={busy}>
                add rule
              </Button>
              <Button variant="outline" onClick={() => void clearCustomRules()} disabled={busy}>
                clear custom rules
              </Button>
            </div>
            <div className="font-mono text-[11px] uppercase tracking-[0.16em] text-bone-500">
              literal values are encrypted at rest and hidden from API responses and bundle exports
            </div>
          </PanelBody>
        </Panel>
      </div>

      <Panel title="tool policy" accent className="mt-5">
        <PanelBody className="space-y-4">
          <div>
            <Label htmlFor="privacy-tool-policy" hint="JSON; saved into the global privacy policy">
              Tool policy JSON
            </Label>
            <textarea
              id="privacy-tool-policy"
              className="mt-1 min-h-[180px] w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
              value={toolPolicyText}
              onChange={(event) => {
                setToolPolicyText(event.target.value);
                setToolPolicyDirty(true);
              }}
            />
          </div>
          <div className="flex gap-2">
            <Button onClick={() => void saveToolPolicy()} disabled={busy}>
              save tool policy
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setToolPolicyDirty(false);
                const toolPolicy = policy["tool_policy"];
                setToolPolicyText(JSON.stringify(toolPolicy ?? {}, null, 2));
              }}
              disabled={busy || !toolPolicyDirty}
            >
              reset
            </Button>
          </div>
        </PanelBody>
      </Panel>

      <Panel title="per-model overrides" accent className="mt-5">
        <PanelBody className="space-y-4">
          <div>
            <Label htmlFor="privacy-model-select">Model</Label>
            <select
              id="privacy-model-select"
              className="mt-1 w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
              value={selectedModel}
              onChange={(event) => {
                const name = event.target.value;
                setSelectedModel(name);
                setModelPrivacyDirty(false);
                const model = models.find((entry) => entry.name === name);
                setModelPrivacyText(JSON.stringify(model?.privacy ?? {}, null, 2));
              }}
            >
              <option value="">select model…</option>
              {models.map((model) => (
                <option key={model.name} value={model.name}>
                  {model.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label
              htmlFor="privacy-model-json"
              hint="JSON; merged over global policy for this model"
            >
              Override JSON
            </Label>
            <textarea
              id="privacy-model-json"
              className="mt-1 min-h-[140px] w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
              value={modelPrivacyText}
              onChange={(event) => {
                setModelPrivacyText(event.target.value);
                setModelPrivacyDirty(true);
              }}
            />
          </div>
          <div className="flex gap-2">
            <Button
              onClick={() => void saveModelPrivacy()}
              disabled={busy || selectedModel.length === 0}
            >
              save model override
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setModelPrivacyDirty(false);
                const model = models.find((entry) => entry.name === selectedModel);
                setModelPrivacyText(JSON.stringify(model?.privacy ?? {}, null, 2));
              }}
              disabled={busy || !modelPrivacyDirty}
            >
              reset
            </Button>
          </div>
        </PanelBody>
      </Panel>

      <Panel title="test bench" accent className="mt-5">
        <PanelBody className="space-y-4">
          <div>
            <Label htmlFor="privacy-test-text" hint="in-memory only; never logged">
              Sample text
            </Label>
            <textarea
              id="privacy-test-text"
              className="mt-1 min-h-[96px] w-full border border-bone-700 bg-ink-900 px-3 py-2 font-mono text-[12px]"
              value={testText}
              onChange={(event) => setTestText(event.target.value)}
              placeholder="Paste text to test detection, sanitization, and rehydration"
            />
          </div>
          <Button onClick={() => void runTest()} disabled={testBusy || testText.length === 0}>
            {testBusy ? "running…" : "run test"}
          </Button>
          {testResult !== undefined ? (
            <div className="space-y-3">
              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.16em] text-bone-500">
                    upstream (sanitized)
                  </div>
                  <pre className="max-h-[180px] overflow-auto bg-ink-900 p-3 text-[11px] leading-5 text-bone-700">
                    {testResult.inbound ?? ""}
                  </pre>
                </div>
                <div>
                  <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.16em] text-bone-500">
                    client (rehydrated)
                  </div>
                  <pre className="max-h-[180px] overflow-auto bg-ink-900 p-3 text-[11px] leading-5 text-bone-700">
                    {testResult.outbound ?? ""}
                  </pre>
                </div>
              </div>
              <div className="font-mono text-[11px] text-bone-500">
                findings · {testResult.findings.length}
                {testResult.blocked !== undefined
                  ? ` · blocked: ${testResult.blocked.message}`
                  : ""}
              </div>
            </div>
          ) : null}
        </PanelBody>
      </Panel>

      <Panel title="rules" accent className="mt-5">
        <Table>
          <Thead>
            <Tr>
              <Th>Id</Th>
              <Th>Type</Th>
              <Th>Kind</Th>
              <Th>Action</Th>
              <Th>Enabled</Th>
              <Th>Details</Th>
            </Tr>
          </Thead>
          <tbody>
            {(status?.rules ?? []).length === 0 ? (
              <EmptyRow colSpan={6}>no privacy rules loaded</EmptyRow>
            ) : (
              (status?.rules ?? []).map((rule) => (
                <Tr key={rule.id}>
                  <Td>{rule.id}</Td>
                  <Td>{rule.type}</Td>
                  <Td>{rule.kind}</Td>
                  <Td>{rule.action ?? "policy"}</Td>
                  <Td>
                    {rule.enabled ? (
                      <Badge tone="phosphor">yes</Badge>
                    ) : (
                      <Badge tone="muted">no</Badge>
                    )}
                  </Td>
                  <Td>
                    {rule.type === "literal"
                      ? `${rule.value_count ?? 0} value(s) · sealed=${rule.values_sealed ? "yes" : "no"}`
                      : rule.type === "regex"
                        ? `${rule.pattern ?? ""}${rule.validator ? ` · validator=${rule.validator}` : ""}`
                        : `${rule.command_rule_count ?? 0} command rule(s)`}
                  </Td>
                </Tr>
              ))
            )}
          </tbody>
        </Table>
      </Panel>

      <Panel title="recent findings" accent className="mt-5">
        <Table>
          <Thead>
            <Tr>
              <Th>At</Th>
              <Th>Kind</Th>
              <Th>Action</Th>
              <Th>Direction</Th>
              <Th>Rule</Th>
              <Th>Field</Th>
              <Th align="right">Span</Th>
            </Tr>
          </Thead>
          <tbody>
            {(status?.findings ?? []).length === 0 ? (
              <EmptyRow colSpan={7}>no privacy findings recorded yet</EmptyRow>
            ) : (
              (status?.findings ?? []).map((finding, index) => (
                <Tr key={`${finding.at}-${index}`}>
                  <Td>{finding.at}</Td>
                  <Td>{finding.kind}</Td>
                  <Td>{finding.action}</Td>
                  <Td>{finding.direction}</Td>
                  <Td>{finding.ruleId}</Td>
                  <Td>{finding.fieldPath ?? "—"}</Td>
                  <Td align="right">{finding.spanLength}</Td>
                </Tr>
              ))
            )}
          </tbody>
        </Table>
      </Panel>
    </>
  );
}
