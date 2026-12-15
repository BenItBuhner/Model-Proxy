"use client";

import { useCallback, useEffect, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Panel, PanelBody } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Badge, StatusDot } from "@/components/ui/badge";
import { Table, Thead, Tr, Th, Td, EmptyRow } from "@/components/ui/table";
import {
  discoverProxies,
  getProxyStatus,
  type ProxyDiscoveryJob,
  type ProxyDiscoveryReport,
  type ProxyProviderStatus,
} from "@/lib/endpoints";

export default function ProxiesPage(): React.ReactElement {
  return <ProxiesBody />;
}

function ProxiesBody(): React.ReactElement {
  const [providers, setProviders] = useState<ProxyProviderStatus[]>([]);
  const [shared, setShared] = useState<string[]>([]);
  const [report, setReport] = useState<ProxyDiscoveryReport | undefined>(undefined);
  const [job, setJob] = useState<ProxyDiscoveryJob | undefined>(undefined);
  const [target, setTarget] = useState("1000");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const reload = useCallback(async () => {
    try {
      const result = await getProxyStatus();
      setProviders(result.status.providers);
      setShared(result.status.shared);
      setReport(result.last_discovery);
      setJob(result.discovery_job);
      setRunning(result.discovery_job?.status === "running");
      if (result.discovery_job?.status === "failed") {
        setError(result.discovery_job.error ?? "Proxy discovery failed");
      } else {
        setError(undefined);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void reload();
    const id = window.setInterval(() => void reload(), 5000);
    return () => window.clearInterval(id);
  }, [reload]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      void reload();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [reload, running]);

  async function runDiscovery(): Promise<void> {
    setRunning(true);
    setError(undefined);
    try {
      const result = await discoverProxies({
        target_count: Number.parseInt(target, 10) || 50,
        persist: true,
        concurrency: 500,
        source_limit: 50000,
        timeout_ms: 2000,
      });
      setJob(result.job);
      setRunning(result.job.status === "running");
      await reload();
    } catch (err) {
      setError((err as Error).message);
      setRunning(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="egress"
        title="Proxy discovery"
        description="Verify public HTTP proxies across configured providers and persist the shared pool."
        actions={
          <Button variant="outline" onClick={reload}>
            Refresh
          </Button>
        }
      />

      {error !== undefined ? (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-alert-500/30 bg-alert-500/10 px-4 py-3 text-sm">
          <StatusDot tone="danger" />
          <span className="text-alert-500">{error}</span>
        </div>
      ) : null}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]">
        <Panel title="Discovery" accent>
          <PanelBody className="space-y-4">
            <div>
              <Label htmlFor="target-count" hint="persisted as MODEL_PROXY_EGRESS_PROXY_N">
                Target count
              </Label>
              <Input
                id="target-count"
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                monospace
              />
            </div>
            <Button onClick={runDiscovery} disabled={running}>
              {running ? "Discovering…" : "Discover proxies"}
            </Button>
            <div className="text-xs text-bone-500">Shared pool · {shared.length}</div>
            {job !== undefined ? (
              <div className="text-xs text-bone-500">
                Job · {job.status}
                {job.report !== undefined ? ` · accepted ${job.report.accepted.length}` : ""}
                {job.progress !== undefined
                  ? ` · ${job.progress.accepted}/${job.progress.targetCount} accepted · ${job.progress.candidatesTested}/${job.progress.candidatesFetched} tested`
                  : ""}
              </div>
            ) : null}
          </PanelBody>
        </Panel>

        <Panel title="Provider coverage" accent>
          <Table>
            <Thead>
              <Tr>
                <Th>Provider</Th>
                <Th align="center">Enabled</Th>
                <Th align="right">Proxies</Th>
              </Tr>
            </Thead>
            <tbody>
              {providers.length === 0 ? (
                <EmptyRow colSpan={3}>No proxy-enabled providers</EmptyRow>
              ) : (
                providers.map((provider) => (
                  <Tr key={provider.provider}>
                    <Td>{provider.provider}</Td>
                    <Td align="center">
                      {provider.enabled ? (
                        <Badge tone="phosphor">Yes</Badge>
                      ) : (
                        <Badge tone="muted">No</Badge>
                      )}
                    </Td>
                    <Td align="right">{provider.proxyCount}</Td>
                  </Tr>
                ))
              )}
            </tbody>
          </Table>
        </Panel>
      </div>

      <Panel title="Last discovery" accent className="mt-5">
        <PanelBody>
          {report === undefined ? (
            <div className="text-xs text-bone-300">No discovery run yet</div>
          ) : (
            <pre className="max-h-[420px] overflow-auto bg-ink-900 p-4 text-[11px] leading-5 text-bone-700">
              {JSON.stringify(report, null, 2)}
            </pre>
          )}
        </PanelBody>
      </Panel>
    </>
  );
}
