export interface OpenAiBudgetScope {
  organizationId: string;
  projectId: string;
}

export const openAiOrganizationId = (value: unknown): value is string =>
  typeof value === "string" && /^org[-_][A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u.test(value);

export const openAiProjectId = (value: unknown): value is string =>
  typeof value === "string" && /^proj_[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u.test(value);
