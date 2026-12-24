export interface RuntimeSwitchEnvironment {
  DS_RUNTIME_PAUSED?: string;
  DS_CHAT_DISABLED?: string;
}

type Work = "generation" | "web" | "files" | "voice" | "memory" | "compression";
type ScheduledJob = "billing" | "pricing" | "file-maintenance" | "import-maintenance";

function paused(env: RuntimeSwitchEnvironment, scopes: readonly string[]) {
  if (!env.DS_RUNTIME_PAUSED) return false;
  const configured = env.DS_RUNTIME_PAUSED.split(",").map(scope => scope.trim().toLowerCase());
  return scopes.some(scope => configured.includes(scope.toLowerCase()));
}

export function runtimePaused(env: RuntimeSwitchEnvironment, work: Work,
  model?: { provider: string; id?: string | null; externalId?: string | null }) {
  if (work === "generation" && env.DS_CHAT_DISABLED === "true") return true;
  const scopes: string[] = ["all", work];
  if (model) {
    scopes.push("provider:" + model.provider);
    if (model.provider === "google") scopes.push("provider:gemini");
    if (model.id) scopes.push("model:" + model.id);
    if (model.externalId) scopes.push("model:" + model.externalId);
  }
  return paused(env, scopes);
}

export function scheduledJobPaused(env: RuntimeSwitchEnvironment, job: ScheduledJob) {
  return paused(env, ["job:" + job]);
}
