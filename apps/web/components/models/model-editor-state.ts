export interface ModelEditorTarget {
  active?: string;
  creatingNew: boolean;
}

export type ModelPersistOperation =
  | { kind: "create"; name: string; config: Record<string, unknown> }
  | { kind: "update"; name: string; config: Record<string, unknown> }
  | { kind: "none"; reason: string };

export interface CreatedModelEditorState extends ModelEditorTarget {
  active: string;
  creatingNew: false;
  logicalName: string;
  raw: string;
}

/** Resolve the write explicitly before issuing it. In particular, an editor
 * with no create flag and no active model has no valid save operation. */
export function planModelPersist(
  target: ModelEditorTarget,
  raw: string,
): ModelPersistOperation {
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Model JSON must be an object.");
  }
  const config = parsed as Record<string, unknown>;

  if (target.creatingNew) {
    const rawName = config["logical_name"];
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name.length === 0) throw new Error("logical_name is required to create a model.");
    return { kind: "create", name, config };
  }

  const active = target.active?.trim() ?? "";
  if (active.length === 0) {
    return { kind: "none", reason: "No model is selected; nothing was saved." };
  }
  return { kind: "update", name: active, config };
}

/** A successful create becomes an edit of the created logical name. The next
 * save therefore plans a PUT for that exact name rather than another create or
 * a no-op against an undefined active selection. */
export function stateAfterModelCreate(
  operation: Extract<ModelPersistOperation, { kind: "create" }>,
): CreatedModelEditorState {
  return {
    active: operation.name,
    creatingNew: false,
    logicalName: operation.name,
    raw: JSON.stringify({ ...operation.config, logical_name: operation.name }, null, 2),
  };
}
