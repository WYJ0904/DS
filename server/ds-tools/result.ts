import type { MeteredToolOperation, ToolMeterUsage } from "./charging";

export type ToolResultSource =
  | { kind: "search"; query: string }
  | { kind: "link"; url: string }
  | { kind: "attachment"; fileId: string; name: string; format: string; contentHash: string }
  | { kind: "image_question"; fileId: string; name: string; format: string; contentHash: string; question: string }
  | { kind: "video_question"; fileId: string; name: string; format: string; contentHash: string; question: string };

export type ToolResultLocation =
  | { kind: "page"; page: number }
  | { kind: "worksheet"; name: string; range?: string }
  | { kind: "section"; name: string }
  | { kind: "image"; index: number; width?: number; height?: number }
  | { kind: "frame"; index: number; timestampMs: number }
  | { kind: "audio"; startMs: number; endMs: number }
  | { kind: "caption"; startMs: number; endMs: number }
  | { kind: "web"; url: string; title: string };

/** Internal provenance for encrypted, owner-scoped results. Do not return this envelope from public APIs. */
export interface ToolResultEnvelope<Content, Source extends ToolResultSource = ToolResultSource> {
  version: 1;
  taskId: string;
  accountId: string;
  conversationId: string;
  tool: MeteredToolOperation | "local_text" | "video_captions";
  source: Source;
  content: Content;
  locations: readonly ToolResultLocation[];
  integrity: { complete: boolean; truncated: boolean };
  supplierRequestId: string | null;
  actualUsage: readonly ToolMeterUsage[];
  chargeEventId: string | null;
  createdAt: number;
  expiresAt: number;
}
