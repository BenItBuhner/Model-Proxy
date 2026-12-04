import { describe, expect, it } from "bun:test";
import {
  planModelPersist,
  stateAfterModelCreate,
} from "../components/models/model-editor-state.ts";

describe("model editor persistence", () => {
  it("turns create into edit and saves the next edit against the created logical name", () => {
    const create = planModelPersist(
      { creatingNew: true, active: undefined },
      JSON.stringify({ logical_name: "  support-chat  ", timeout_seconds: 60 }),
    );
    expect(create).toEqual({
      kind: "create",
      name: "support-chat",
      config: { logical_name: "  support-chat  ", timeout_seconds: 60 },
    });
    if (create.kind !== "create") throw new Error("expected create");

    const created = stateAfterModelCreate(create);
    expect(created.active).toBe("support-chat");
    expect(created.creatingNew).toBe(false);
    expect(JSON.parse(created.raw)).toEqual({ logical_name: "support-chat", timeout_seconds: 60 });

    const editedRaw = JSON.stringify({ ...JSON.parse(created.raw), timeout_seconds: 90 });
    const update = planModelPersist(created, editedRaw);
    expect(update).toEqual({
      kind: "update",
      name: "support-chat",
      config: { logical_name: "support-chat", timeout_seconds: 90 },
    });
  });

  it("never produces a successful write operation without create mode or an active model", () => {
    const operation = planModelPersist(
      { creatingNew: false, active: undefined },
      JSON.stringify({ logical_name: "orphan-editor" }),
    );

    expect(operation.kind).toBe("none");
    expect(operation).toEqual({
      kind: "none",
      reason: "No model is selected; nothing was saved.",
    });
  });

  it("updates the active route even if the JSON logical name changes", () => {
    const operation = planModelPersist(
      { creatingNew: false, active: "existing-model" },
      JSON.stringify({ logical_name: "renamed-model" }),
    );

    expect(operation.kind).toBe("update");
    expect(operation.kind === "update" && operation.name).toBe("existing-model");
  });

  it("rejects missing create names and non-object JSON before any request", () => {
    expect(() => planModelPersist({ creatingNew: true }, "{}")).toThrow(
      "logical_name is required",
    );
    expect(() => planModelPersist({ creatingNew: true }, "[]")).toThrow(
      "Model JSON must be an object",
    );
    expect(() => planModelPersist({ creatingNew: true }, "not json")).toThrow();
  });
});
