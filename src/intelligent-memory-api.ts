import { memoryAutomationPath as intelligentMemoryPath, type MemoryAutomationModelOption,
  type MemoryAutomationSettings, type MemoryAutomationTaskView } from "../server/contracts/ds-memory-automation";
import type {
  IntelligentMemoryChange, IntelligentMemoryProposal, IntelligentMemoryReceipt,
} from "../server/contracts/ds-intelligent-memory";
import { HistoryError, historyFetch } from "./chat-history-api";

export type { MemoryAutomationModelOption, MemoryAutomationTaskView };

export type IntelligentMemoryOverview = {
  settings: MemoryAutomationSettings;
  proposals: IntelligentMemoryProposal[];
  revisions: IntelligentMemoryChange[];
  tasks: MemoryAutomationTaskView[];
  models: MemoryAutomationModelOption[];
  independentAvailable: boolean;
  flash?: boolean;
};

export { intelligentMemoryPath };

export async function readIntelligentMemory(context: string, signal: AbortSignal): Promise<IntelligentMemoryOverview> {
  const response = await historyFetch(context, intelligentMemoryPath, { signal });
  const data: IntelligentMemoryOverview = await response.json();
  if (!data?.settings || !Number.isSafeInteger(data.settings.revision) || !Array.isArray(data.proposals)
    || !Array.isArray(data.revisions) || !Array.isArray(data.tasks) || !Array.isArray(data.models)
    || typeof data.independentAvailable !== "boolean") throw new HistoryError("INTELLIGENT_MEMORY_UNAVAILABLE", 503);
  return data;
}

async function post(context: string, path: string, body: object, signal: AbortSignal) {
  const response = await historyFetch(context, intelligentMemoryPath + path, {
    method: "POST", body: JSON.stringify(body), signal,
  });
  return response.json();
}

export async function saveAutomationSettings(context: string, settings: MemoryAutomationSettings, signal: AbortSignal) {
  const receipt: { settings: MemoryAutomationSettings } = await post(context, "/settings", settings, signal);
  if (!Number.isSafeInteger(receipt?.settings?.revision) || receipt.settings.revision < settings.revision) {
    throw new HistoryError("INTELLIGENT_MEMORY_UNAVAILABLE", 503);
  }
  return receipt.settings;
}

type ProposalDecision = { action: "accept" | "reject" } | { action: "edit"; content: string };

export async function decideIntelligentMemory(context: string, proposal: IntelligentMemoryProposal,
  decision: ProposalDecision, signal: AbortSignal) {
  const receipt: IntelligentMemoryReceipt = await post(context, "/suggestions/" + encodeURIComponent(proposal.id), {
    version: proposal.version, ...decision,
  }, signal);
  const rejected = decision.action === "reject";
  const confirmed = rejected ? receipt?.status === "rejected" && receipt.reason === "rejected"
    : receipt?.status === "applied" && receipt.change?.proposalId === proposal.id;
  if (!confirmed) throw new HistoryError("INTELLIGENT_MEMORY_UNAVAILABLE", 503);
  return receipt;
}

export async function undoIntelligentMemory(context: string, change: IntelligentMemoryChange, signal: AbortSignal) {
  const receipt: IntelligentMemoryReceipt = await post(context, "/revisions/" + encodeURIComponent(change.id) + "/undo", {}, signal);
  if (receipt?.status !== "undone" || receipt.change?.proposalId !== change.proposalId
    || receipt.change?.targetId !== change.targetId) throw new HistoryError("INTELLIGENT_MEMORY_UNAVAILABLE", 503);
  return receipt;
}
