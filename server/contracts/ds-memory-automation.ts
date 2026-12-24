export interface MemoryAutomationSettings {
  revision: number;
  autoExtract: boolean;
  autoUpdate: boolean;
  confirmNew: boolean;
  sensitive: "require_confirmation" | "skip";
  layers: { profile: boolean; role: boolean; conversation: boolean };
  modelId: string;
  allowCrossProvider: boolean;
}

export type MemoryAutomationTaskKind = "interpret" | "extract";

export interface MemoryAutomationTaskView {
  id: string;
  status: "pending" | "authorization_required" | "budget_reserved" | "dispatched" | "completed"
    | "reconciliation_required" | "canceled" | "failed";
  kind: MemoryAutomationTaskKind;
  modelId: string;
  createdAt: string;
  errorCode?: string | null;
}

export interface MemoryAutomationModelOption {
  id: string;
  label: string;
  provider: "deepseek" | "google" | "openai";
}

export const memoryAutomationPath = "/api/memory/intelligent";
