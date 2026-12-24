import type { ChatThinkingCapability } from "./task11-chat";
import type { ChatFileFormat } from "./ds-files";
import type { ChatWebCapability } from "./ds-tools";
import type { ChatVideoSourceFormat } from "./ds-video";

export const modelProviders = ["deepseek", "google", "openai"] as const;
export type ModelProvider = typeof modelProviders[number];
export type ModelScope = "admins" | "percentage" | "all";
export type ModelCategory = "everyday" | "reasoning" | "specialized" | "other";
export type ChatModelAvailability = "ready" | "unsupported" | "provider_unavailable" | "disabled";
export type ModelChatCompatibility = "text_chat" | "interactions_agent" | "audio_transcription" | "unsupported_protocol";

export interface ModelPresentation {
  category: ModelCategory;
  family: string | null;
  version: string | null;
  recommended: boolean;
  sortOrder: number;
}

export interface ModelPolicy {
  mode: ModelScope;
  percent: number;
}

interface ModelIdentity {
  id: string;
  name: string;
  provider: ModelProvider;
  externalId: string;
}

export interface ChatModel extends ModelIdentity, ModelPresentation {
  availability: ChatModelAvailability;
  budgetNotice?: string;
  thinkingCapability: ChatThinkingCapability;
  webCapability?: ChatWebCapability;
  fileCapability?: {
    status: "supported" | "unavailable";
    formats?: readonly ChatFileFormat[];
    maxBytes?: number;
    maxBytesByFormat?: Partial<Record<ChatFileFormat, number>>;
    chunkBytes?: number;
    inputMode?: "text-only" | "provider-file";
    imageAnalysis?: "available" | "unavailable";
    videoFormats?: readonly ChatVideoSourceFormat[];
    videoAnalysis?: "available" | "unavailable";
    platform?: true;
  };
}

export interface ManagedModel extends ModelIdentity, ModelPresentation, ModelPolicy {
  enabled: boolean;
  available: boolean;
  providerGenerationUnavailable: boolean;
  removed: boolean;
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
  contextWindow: number | null;
  thinking: boolean | null;
  thinkingCapability: ChatThinkingCapability;
  chatCompatibility: ModelChatCompatibility;
  openAIPublishedPrice?: {
    source: string;
    reviewedOn: string;
    inputMicrosPerMillion: number;
    cachedInputMicrosPerMillion: number | null;
    cacheWrite30mMicrosPerMillion: number | null;
    outputMicrosPerMillion: number;
  };
  verifiedAt: number | null;
  revision: number;
}

export interface ManagedConnection {
  provider: ModelProvider;
  name: string;
  enabled: boolean;
  maskedKey: string;
  discoveredAt: number;
  revision: number;
  models: ManagedModel[];
}

export interface ModelRegistry {
  connections: ManagedConnection[];
}
