import type { ProfileMemoryClearConfirmation, ProfileMemorySettings } from "./ds-memory";
import type { RoleStatus } from "./ds-roles";

export const roleMemoryCategories = ["event", "relationship", "agreement", "fact", "ongoing", "background"] as const;
export const roleMemoryContextEntryLimit = 8;
export const roleMemoryContextByteLimit = 1024;

export type RoleMemoryCategory = typeof roleMemoryCategories[number];

export interface RoleMemorySource {
  conversationId: string;
  branchId: string;
  messageId: string | null;
}

export interface RoleMemoryInput {
  content: string;
  category?: RoleMemoryCategory;
  eventAt?: string | null;
  source?: RoleMemorySource | null;
}

export interface RoleMemoryUpdate {
  revision: number;
  content?: string;
  category?: RoleMemoryCategory;
  eventAt?: string | null;
  authorized?: boolean;
}

export interface RoleMemory {
  id: string;
  roleRef: string;
  roleVersion: number | null;
  content: string;
  category: RoleMemoryCategory;
  eventAt: string | null;
  source: RoleMemorySource | null;
  sourceType: "manual" | "explicit";
  userConfirmed: boolean;
  confidence: "user_stated";
  authorized: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export type RoleMemoryContinuity = Extract<RoleMemoryCategory, "agreement" | "relationship">;
export type RoleMemoryRecall = Pick<RoleMemory, "content" | "eventAt"> & { continuity?: RoleMemoryContinuity };

export function roleMemoryContextValue({ content, eventAt }: RoleMemoryRecall) {
  return eventAt === null ? content : { content, eventAt };
}

export interface RoleMemoryList {
  settings: ProfileMemorySettings;
  memories: RoleMemory[];
  roleStatus: RoleStatus;
  nextOffset?: number;
}

export type RoleMemoryClearConfirmation = ProfileMemoryClearConfirmation;

export function isRoleMemoryCategory(value: unknown): value is RoleMemoryCategory {
  return roleMemoryCategories.some(category => category === value);
}
