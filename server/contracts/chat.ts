import type { AuthenticatedUser } from "./identity";

export interface PageQuery {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

export interface ModelMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** P0 contract. A server-side implementation can map these fields to DeepSeek. */
export interface DeepSeekAdapter {
  complete(input: {
    model: string;
    messages: readonly ModelMessage[];
    signal?: AbortSignal;
  }): Promise<{ text: string; usage: TokenUsage }>;
}

export interface Conversation {
  readonly id: string;
  readonly roleKey: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface ChatMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: string;
}

/** All operations are scoped to the authenticated DS user. */
export interface ChatHistory {
  createConversation(actor: AuthenticatedUser, input: {
    roleKey: string;
    title: string;
  }): Promise<Conversation>;
  listConversations(actor: AuthenticatedUser, page: PageQuery): Promise<Page<Conversation>>;
  appendMessage(actor: AuthenticatedUser, input: {
    conversationId: string;
    role: ChatMessage["role"];
    content: string;
  }): Promise<ChatMessage>;
  listMessages(
    actor: AuthenticatedUser, conversationId: string, page: PageQuery,
  ): Promise<Page<ChatMessage>>;
  search(actor: AuthenticatedUser, input: PageQuery & { query: string }): Promise<Page<ChatMessage>>;
}

/** Receives context already scoped by the caller. Original history is preserved. */
export interface ContextCompressor {
  compress(input: {
    messages: readonly ModelMessage[];
    maxTokens: number;
  }): Promise<readonly ModelMessage[]>;
}
