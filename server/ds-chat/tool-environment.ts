import { formalDsOrigin } from "../auth/native-aeris";

export interface Task15Environment {
  DS_ENV?: string;
  DS_AUTH_ORIGIN?: string;
  DS_TASK15_PRODUCTION_ENABLED?: string;
}

function isolated(env: Task15Environment) {
  return env.DS_ENV === "local" || env.DS_ENV === "preview";
}

function formal(env: Task15Environment) {
  return env.DS_ENV === "production" && env.DS_AUTH_ORIGIN === formalDsOrigin;
}

export function task15ToolsAllowed(env: Task15Environment) {
  return isolated(env) || (formal(env) && env.DS_TASK15_PRODUCTION_ENABLED === "true");
}

// An owner may clear an existing remote attachment while new tools are disabled.
export function task15ExistingFileCleanupAllowed(env: Task15Environment) {
  return isolated(env) || formal(env);
}
