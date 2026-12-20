"use client";
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Panel, PanelBody } from "@/components/ui/panel";

type Route = {
  id: string;
  logical: string;
  provider: string;
  model: string;
  context?: number;
  vision?: boolean;
  tools: boolean | null;
  streaming: boolean;
  load: number;
  capacity: number;
};
type Peer = {
  id: string;
  localId: string;
  online: boolean;
  offers: Route[];
  accept: string[];
  share: string[];
  limit: number;
  rpm?: number;
  preferLocal: boolean;
  latency?: number;
  active: number;
};
type Status = { routes: Route[]; peers: Peer[] };
const path = "/v1/admin/connect";
function PeerPanel({
  peer,
  routes,
  submit,
  busy,
}: {
  peer: Peer;
  routes: Route[];
  submit: (body: unknown) => void;
  busy: boolean;
}) {
  const [draft, setDraft] = useState(peer);
  return (
    <Panel
      className="mt-5"
      title={peer.id.slice(0, 16)}
      subtitle={
        peer.online ? `Online · ${peer.latency ?? 0} ms · ${peer.active} active` : "Offline"
      }
    >
      <PanelBody className="space-y-5 text-sm">
        <details>
          <summary className="cursor-pointer">Verify fingerprints</summary>
          <div className="break-all font-mono text-xs">
            Remote {peer.id}
            <br />
            Local {peer.localId}
          </div>
        </details>
        <div className="grid gap-6 md:grid-cols-2">
          {(["share", "accept"] as const).map((direction) => {
            const options = direction === "share" ? routes : peer.offers;
            return (
              <fieldset key={direction} className="min-w-0 space-y-2">
                <legend className="font-semibold">
                  {direction === "share" ? "Share local deployments" : "Accept remote deployments"}
                </legend>
                {options.length === 0 && <p className="text-bone-500">No routes available.</p>}
                <div className="max-h-72 space-y-2 overflow-y-auto">
                  {[...new Set([...options.map((r) => r.id), ...draft[direction]])].map((id) => {
                    const route = options.find((r) => r.id === id);
                    return (
                      <label key={id} className="flex cursor-pointer items-start gap-2 break-all">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={draft[direction].includes(id)}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              [direction]: e.target.checked
                                ? [...draft[direction], id]
                                : draft[direction].filter((x) => x !== id),
                            })
                          }
                        />
                        {route ? (
                          <span>
                            {route.logical}{" "}
                            <span className="text-bone-500">
                              via {route.provider} / {route.model}
                            </span>
                            <small className="block text-bone-500">
                              {id.slice(0, 10)} · {route.load}/{route.capacity} load{" "}
                              {route.context && ` · ${route.context} context`}{" "}
                              {route.vision && " · vision"}
                              {route.tools && " · tools"}
                              {route.streaming && " · streaming"}
                            </small>
                          </span>
                        ) : (
                          <span>Unavailable · {id.slice(0, 12)}</span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}
        </div>
        <div className="flex flex-wrap items-end gap-4">
          <label htmlFor={peer.id + "-limit"}>
            Concurrent requests
            <Input
              id={peer.id + "-limit"}
              type="number"
              min={1}
              max={128}
              value={draft.limit}
              onChange={(e) => setDraft({ ...draft, limit: Number(e.target.value) })}
            />
          </label>
          <label htmlFor={peer.id + "-rpm"}>
            Inbound requests/min (0 unlimited)
            <Input
              id={peer.id + "-rpm"}
              type="number"
              min={0}
              max={60000}
              value={draft.rpm ?? 0}
              onChange={(e) => setDraft({ ...draft, rpm: Number(e.target.value) })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.preferLocal}
              onChange={(e) => setDraft({ ...draft, preferLocal: e.target.checked })}
            />{" "}
            Prefer local capacity
          </label>
        </div>
        <div className="flex gap-3">
          <Button
            disabled={busy}
            onClick={() =>
              submit({
                action: "configure",
                id: peer.id,
                share: draft.share,
                accept: draft.accept,
                limit: draft.limit,
                rpm: draft.rpm,
                preferLocal: draft.preferLocal,
              })
            }
          >
            Save permissions
          </Button>
          <Button
            disabled={busy}
            variant="danger"
            onClick={() => {
              if (confirm("Disconnect this peer and revoke its access?"))
                submit({ action: "remove", id: peer.id });
            }}
          >
            Unpair
          </Button>
        </div>
      </PanelBody>
    </Panel>
  );
}
export default function ConnectPage() {
  const [status, setStatus] = useState<Status>(),
    [url, setUrl] = useState(""),
    [invite, setInvite] = useState(""),
    [code, setCode] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    try {
      setStatus(await apiFetch<Status>(path));
    } catch {
      setError("Could not load peer status.");
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  async function submit(body: unknown) {
    setBusy(true);
    setError("");
    try {
      const result = await apiFetch<{ code?: string }>(path, { method: "POST", body });
      setInvite(result.code ?? "");
      setCode("");
      await refresh();
    } catch {
      setError("Change failed. Check the endpoint, invite or permission settings.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageHeader
        eyebrow="Network"
        title="MP Connect"
        description="Pair deployments and choose which requests can cross each connection. Both permission lists start empty."
      />
      <div className="grid gap-5 md:grid-cols-2">
        <Panel title="Create an invite">
          <PanelBody className="space-y-3 text-sm">
            <label htmlFor="connect-url">
              Reachable WebSocket URL for this node
              <Input
                id="connect-url"
                placeholder="wss://proxy.example.org"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <Button disabled={!url || busy} onClick={() => submit({ action: "invite", url })}>
              Create one-time invite
            </Button>
            {invite && (
              <>
                <p>Send privately. Expires in 10 minutes.</p>
                <Input
                  aria-label="One-time invite"
                  readOnly
                  type="password"
                  value={invite}
                  onFocus={(e) => e.target.select()}
                />
                <Button
                  variant="outline"
                  onClick={() =>
                    void (navigator.clipboard?.writeText(invite) ?? Promise.reject()).catch(() =>
                      setError("Select the invite field and copy manually."),
                    )
                  }
                >
                  Copy invite
                </Button>
              </>
            )}
          </PanelBody>
        </Panel>
        <Panel title="Join a peer">
          <PanelBody className="space-y-3 text-sm">
            <label htmlFor="connect-code">
              Private invite from a trusted deployment
              <Input
                id="connect-code"
                type="password"
                autoComplete="off"
                value={code}
                onChange={(e) => setCode(e.target.value.trim())}
              />
            </label>
            <Button disabled={!code || busy} onClick={() => submit({ action: "accept", code })}>
              Connect outbound
            </Button>
          </PanelBody>
        </Panel>
      </div>
      {error && (
        <p role="alert" className="mt-4 text-alert-500">
          {error}
        </p>
      )}
      <p className="mt-6 text-sm text-bone-500">
        Only accept trusted deployments. They receive prompts, attachments and tool data. Revoking a
        route stops requests on that route. Other streams stay connected.
      </p>
      {status?.peers.map((peer) => (
        <PeerPanel key={peer.id} peer={peer} routes={status.routes} submit={submit} busy={busy} />
      ))}
    </>
  );
}
