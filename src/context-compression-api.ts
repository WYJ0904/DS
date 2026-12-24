import { contextCompressionPath, type ContextCompressionSettings, type ContextSummarySource,
  type ContextSummaryView } from "../server/contracts/ds-context";
import { HistoryError, historyFetch } from "./chat-history-api";

type CompressionAvailability = "disabled" | "isolated_mock" | "ready";

export interface CompressionSettingsView {
  settings: ContextCompressionSettings;
  availability: CompressionAvailability;
  flash?: boolean;
}

export interface CompressionSummaryView {
  summary: ContextSummaryView | null;
  availability: CompressionAvailability;
  job?: { state: "queued" | "running" | "paused" | "failed"; reason: string | null } | null;
}

const unavailable = () => new HistoryError("CONTEXT_COMPRESSION_UNAVAILABLE", 503);

function isAvailability(value: unknown): value is CompressionAvailability {
  return value === "disabled" || value === "isolated_mock" || value === "ready";
}

async function readSettings(response: Response): Promise<CompressionSettingsView> {
  const view: CompressionSettingsView = await response.json();
  const settings = view?.settings;
  if (!settings || !isAvailability(view.availability) || !Number.isSafeInteger(settings.revision) || settings.revision < 0
    || typeof settings.enabled !== "boolean" || typeof settings.authorized !== "boolean"
    || typeof settings.allowCrossProvider !== "boolean"
    || !(settings.modelMode === "current" && settings.modelId === null
      || settings.modelMode === "specific" && typeof settings.modelId === "string" && settings.modelId.length > 0)) throw unavailable();
  return view;
}

export async function readCompressionSettings(context: string, signal: AbortSignal) {
  return readSettings(await historyFetch(context, contextCompressionPath, { signal }));
}

export async function saveCompressionSettings(context: string, settings: ContextCompressionSettings, signal: AbortSignal) {
  const view = await readSettings(await historyFetch(context, contextCompressionPath, {
    method: "PUT", body: JSON.stringify(settings), signal,
  }));
  if (view.settings.revision <= settings.revision) throw unavailable();
  return view;
}

export async function readCompressionSummary(context: string, conversationId: string, branchId: string,
  revision: number, signal: AbortSignal): Promise<CompressionSummaryView> {
  const params = new URLSearchParams({ conversationId, branchId, revision: String(revision) });
  const response = await historyFetch(context, contextCompressionPath + "/summary?" + params, { signal });
  const view: CompressionSummaryView = await response.json();
  const summary = view?.summary;
  if (!isAvailability(view?.availability) || (summary !== null && (!summary
    || summary.conversationId !== conversationId || summary.branchId !== branchId
    || summary.currentHistoryRevision !== revision
    || !Number.isSafeInteger(summary.historyRevision) || summary.historyRevision < 1 || summary.historyRevision > revision
    || !Number.isSafeInteger(summary.fromPosition) || !Number.isSafeInteger(summary.throughPosition)
    || summary.fromPosition < 1 || summary.throughPosition < summary.fromPosition
    || typeof summary.createdAt !== "string" || !Number.isFinite(Date.parse(summary.createdAt))
    || typeof summary.model !== "string" || (summary.actualMicros !== null
      && (!Number.isSafeInteger(summary.actualMicros) || summary.actualMicros < 0))
    || !Array.isArray(summary.entries) || !summary.entries.every(entry => (
      typeof entry?.text === "string" && Array.isArray(entry.sources) && entry.sources.length > 0
      && entry.sources.every((source: ContextSummarySource) => typeof source?.messageId === "string"
        && (source.attemptId === null || typeof source.attemptId === "string")
        && Number.isSafeInteger(source.position) && source.position >= 1)
    ))))) throw unavailable();
  return view;
}
