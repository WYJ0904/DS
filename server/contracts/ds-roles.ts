export const builtinRoleRefs = ["general", "writing", "coding"] as const;
// Flash's context is measured again after the description and instructions are serialized.
export const roleDraftDescriptionLimit = 1_000_000;
export const roleFieldLimits = {
  name: 80,
  description: 400,
  personality: undefined,
  background: undefined,
  languageStyle: undefined,
  behavior: undefined,
  greeting: 800,
} as const;
// D1 rows hold the serialized settings, search text and revision metadata.
export const roleSettingsByteLimit = 1_980_000;
export const roleRequestBodyBytes = roleSettingsByteLimit * 6 + 4096;

export type BuiltinRoleRef = typeof builtinRoleRefs[number];
export type RoleStatus = "active" | "archived" | "deleted";
export type RoleInput = { [Field in keyof typeof roleFieldLimits]: string };

export interface RoleSummary extends Pick<RoleInput, "name" | "description" | "greeting"> {
  id: string;
  version: number;
  revision: number;
  status: RoleStatus;
  createdAt: string;
  updatedAt: string;
}

export interface RoleDetails extends RoleSummary, RoleInput {}

export interface RoleVersion {
  version: number;
  createdAt: string;
  fields: RoleInput;
}

export function isBuiltinRoleRef(value: unknown): value is BuiltinRoleRef {
  return builtinRoleRefs.some(id => id === value);
}

export function roleInstructions({ name, personality, background, languageStyle, behavior }: RoleInput) {
  return { name, personality, background, languageStyle, behavior };
}
