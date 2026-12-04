"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { ObservabilityFilters } from "@/lib/endpoints";
import { cn } from "@/lib/utils";
import { analyticsTextDraft, mergeAnalyticsFilterDraft } from "./analytics-filter-state";

const DEBOUNCE_MS = 300;

export function AnalyticsFilters({
  filters,
  onChange,
}: {
  filters: ObservabilityFilters;
  onChange: (filters: ObservabilityFilters) => void;
}): React.ReactElement {
  const [draft, setDraft] = useState(() => analyticsTextDraft(filters));
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const committedRef = useRef(filters);
  const draftRef = useRef(draft);

  useEffect(() => {
    committedRef.current = filters;
  }, [filters]);

  useEffect(() => {
    return () => clearTimeout(debounceRef.current);
  }, []);

  // Every commit folds in the whole current draft, so a pending debounce for
  // one field can never be dropped by an edit to another field or by an
  // immediate commit (switch toggle / preset chip).
  const commit = (overrides: Partial<ObservabilityFilters> = {}): void => {
    clearTimeout(debounceRef.current);
    const next = mergeAnalyticsFilterDraft(committedRef.current, draftRef.current, overrides);
    committedRef.current = next;
    onChange(next);
  };

  const setField = (field: keyof typeof draft, value: string): void => {
    const nextDraft = { ...draftRef.current, [field]: value };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => commit(), DEBOUNCE_MS);
  };

  const clearAll = (): void => {
    const empty = { provider: "", model: "", apiKeyEnvVar: "", search: "" };
    draftRef.current = empty;
    setDraft(empty);
    clearTimeout(debounceRef.current);
    committedRef.current = {};
    onChange({});
  };

  const modelPreset = (model: string | undefined): void => {
    const nextDraft = { ...draftRef.current, model: model ?? "" };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    commit({ model });
  };

  return (
    <div className="grid gap-3 bg-ink-800 p-4 shadow-edge md:grid-cols-2 xl:grid-cols-5">
      <Field label="Provider" id="analytics-provider">
        <Input
          id="analytics-provider"
          value={draft.provider}
          onChange={(event) => setField("provider", event.target.value)}
          placeholder="openai"
          monospace
        />
      </Field>
      <Field label="Model" id="analytics-model">
        <Input
          id="analytics-model"
          value={draft.model}
          onChange={(event) => setField("model", event.target.value)}
          placeholder="gpt-4.1"
          monospace
        />
      </Field>
      <Field label="API key env" id="analytics-api-key">
        <Input
          id="analytics-api-key"
          value={draft.apiKeyEnvVar}
          onChange={(event) => setField("apiKeyEnvVar", event.target.value)}
          placeholder="OPENAI_API_KEY_1"
          monospace
        />
      </Field>
      <Field label="Search" id="analytics-search">
        <Input
          id="analytics-search"
          value={draft.search}
          onChange={(event) => setField("search", event.target.value)}
          placeholder="request/model/error"
          monospace
        />
      </Field>
      <div className="flex items-end gap-3">
        <Switch
          checked={filters.cacheHit === true}
          id="analytics-cache-hit"
          onChange={(next) => commit({ cacheHit: next ? true : undefined })}
          label="cache hits"
        />
        <Button type="button" variant="ghost" onClick={clearAll}>
          clear
        </Button>
      </div>
      <div className="flex items-center gap-2 md:col-span-2 xl:col-span-5">
        <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-bone-300">
          quick views
        </span>
        <PresetChip active={filters.model === undefined} onClick={() => modelPreset(undefined)}>
          all models
        </PresetChip>
        <PresetChip
          active={filters.model === "fusion-beta"}
          onClick={() => modelPreset("fusion-beta")}
        >
          fusion
        </PresetChip>
      </div>
    </div>
  );
}

function PresetChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "h-7 px-2.5 font-mono text-[10px] uppercase tracking-[0.12em] transition-colors",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phosphor-500",
        active
          ? "bg-phosphor-100 text-phosphor-500 shadow-edge-phosphor"
          : "text-bone-500 hover:bg-ink-700 hover:text-bone-900",
      )}
    >
      {children}
    </button>
  );
}

function Field({
  label,
  id,
  children,
}: {
  label: string;
  id: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}
