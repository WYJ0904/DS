import type { AuthenticatedUser } from "./identity";

export type MemoryScope =
  | { readonly kind: "profile" }
  | { readonly kind: "role"; readonly roleKey: string }
  | { readonly kind: "conversation"; readonly conversationId: string };

export interface MemoryEntry {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly content: string;
  readonly updatedAt: string;
}

/** P0 contract for user profile, per-user role, and per-conversation memory. */
export interface MemoryStore {
  list(actor: AuthenticatedUser, scope: MemoryScope): Promise<readonly MemoryEntry[]>;
  save(actor: AuthenticatedUser, input: {
    id?: string;
    scope: MemoryScope;
    content: string;
  }): Promise<MemoryEntry>;
  remove(actor: AuthenticatedUser, scope: MemoryScope, id: string): Promise<void>;
}
