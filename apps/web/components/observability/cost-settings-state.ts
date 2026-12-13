export type CostSettingsStatus = "closed" | "loading" | "ready" | "error";

export interface CostSettingsState {
  open: boolean;
  generation: number;
  status: CostSettingsStatus;
  text: string;
  saving: boolean;
  message?: string;
}

export const INITIAL_COST_SETTINGS_STATE: CostSettingsState = {
  open: false,
  generation: 0,
  status: "closed",
  text: "",
  saving: false,
};

export type CostSettingsAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "loadSucceeded"; generation: number; text: string }
  | { type: "loadFailed"; generation: number; message: string }
  | { type: "edit"; text: string }
  | { type: "saveStarted"; generation: number }
  | { type: "saveSucceeded"; generation: number }
  | { type: "saveFailed"; generation: number; message: string };

export function costSettingsReducer(
  state: CostSettingsState,
  action: CostSettingsAction,
): CostSettingsState {
  switch (action.type) {
    case "open":
      return {
        open: true,
        generation: state.generation + 1,
        status: "loading",
        text: "",
        saving: false,
      };
    case "close":
      return {
        ...state,
        open: false,
        generation: state.generation + 1,
        status: "closed",
        saving: false,
        message: undefined,
      };
    case "loadSucceeded":
      if (!isCurrentLoad(state, action.generation)) return state;
      return {
        ...state,
        status: "ready",
        text: action.text,
        saving: false,
        message: undefined,
      };
    case "loadFailed":
      if (!isCurrentLoad(state, action.generation)) return state;
      return { ...state, status: "error", saving: false, message: action.message };
    case "edit":
      return canEditCostSettings(state)
        ? { ...state, text: action.text, message: undefined }
        : state;
    case "saveStarted":
      return canSaveCostSettings(state) && state.generation === action.generation
        ? { ...state, saving: true, message: undefined }
        : state;
    case "saveSucceeded":
      if (!isCurrentSave(state, action.generation)) return state;
      return { ...state, saving: false, message: "saved" };
    case "saveFailed":
      if (state.open && state.generation === action.generation) {
        return { ...state, saving: false, message: action.message };
      }
      return state;
  }
}

export function canEditCostSettings(state: CostSettingsState): boolean {
  return state.open && state.status === "ready" && !state.saving;
}

export function canSaveCostSettings(state: CostSettingsState): boolean {
  return canEditCostSettings(state);
}

function isCurrentLoad(state: CostSettingsState, generation: number): boolean {
  return state.open && state.status === "loading" && state.generation === generation;
}

function isCurrentSave(state: CostSettingsState, generation: number): boolean {
  return state.open && state.saving && state.generation === generation;
}
