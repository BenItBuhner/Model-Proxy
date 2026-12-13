"use client";

import { useEffect, useReducer } from "react";
import { Button } from "@/components/ui/button";
import { Label, Textarea } from "@/components/ui/input";
import { Panel, PanelBody } from "@/components/ui/panel";
import { getAnalyticsPricing, saveAnalyticsPricing } from "@/lib/endpoints";
import {
  INITIAL_COST_SETTINGS_STATE,
  canSaveCostSettings,
  costSettingsReducer,
} from "./cost-settings-state";

export function CostSettingsPanel(): React.ReactElement {
  const [state, dispatch] = useReducer(costSettingsReducer, INITIAL_COST_SETTINGS_STATE);

  useEffect(() => {
    if (!state.open || state.status !== "loading") return;
    const generation = state.generation;
    let cancelled = false;
    getAnalyticsPricing()
      .then((result) => {
        if (cancelled) return;
        dispatch({
          type: "loadSucceeded",
          generation,
          // Empty objects and explicit zero prices are valid, loaded pricing.
          text: JSON.stringify(result.pricing, null, 2),
        });
      })
      .catch((err) => {
        if (!cancelled) {
          dispatch({ type: "loadFailed", generation, message: (err as Error).message });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [state.generation, state.open, state.status]);

  const save = async (): Promise<void> => {
    if (!canSaveCostSettings(state)) return;
    const generation = state.generation;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(state.text) as unknown;
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Pricing must be a JSON object.");
      }
      parsed = value as Record<string, unknown>;
    } catch (err) {
      dispatch({ type: "saveFailed", generation, message: (err as Error).message });
      return;
    }

    dispatch({ type: "saveStarted", generation });
    try {
      await saveAnalyticsPricing(parsed);
      dispatch({ type: "saveSucceeded", generation });
    } catch (err) {
      dispatch({ type: "saveFailed", generation, message: (err as Error).message });
    }
  };

  if (!state.open) {
    return (
      <Button type="button" variant="outline" onClick={() => dispatch({ type: "open" })}>
        cost settings
      </Button>
    );
  }

  const editable = canSaveCostSettings(state);
  return (
    <Panel
      title="cost settings"
      subtitle="default actual vs typical pricing"
      accent
      toolbar={
        <Button type="button" variant="ghost" size="sm" onClick={() => dispatch({ type: "close" })}>
          close
        </Button>
      }
    >
      <PanelBody className="space-y-3">
        <div>
          <Label htmlFor="analytics-pricing-json">Pricing JSON</Label>
          <Textarea
            id="analytics-pricing-json"
            value={state.text}
            disabled={!editable}
            aria-busy={state.status === "loading"}
            onChange={(event) => dispatch({ type: "edit", text: event.target.value })}
            className="min-h-[220px]"
            placeholder={state.status === "loading" ? "Loading current pricing…" : undefined}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" disabled={!editable} onClick={() => void save()}>
            {state.saving ? "saving…" : "save pricing"}
          </Button>
          <span
            className="font-mono text-[11px] uppercase tracking-[0.14em] text-bone-500"
            role="status"
          >
            {state.status === "loading"
              ? "loading current pricing…"
              : state.status === "error"
                ? `load failed · ${state.message ?? "unknown error"}`
                : (state.message ?? "current pricing loaded")}
          </span>
        </div>
      </PanelBody>
    </Panel>
  );
}
