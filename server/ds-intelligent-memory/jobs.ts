import { commercialAdmissionEnabled } from "../auth/native-aeris";
import type { ContextJobEnvironment } from "../ds-context/jobs";
import type { RoleModelEnvironment } from "../ds-roles/role-model";
import { runtimePaused } from "../ds-security/switches";
import { advanceMemoryAutomation, readQueuedMemoryConversations, type MemoryRuntimeEnvironment } from "./automation";
import { backgroundActor } from "./background-actor";
import { automaticMemoryFunding, createUnbilledMemoryRuntime, qualifiedMemoryUsage } from "./unbilled-runtime";
import { memoryManagementEnabled } from "./settings";

type MemoryWorkerEnvironment = RoleModelEnvironment & MemoryRuntimeEnvironment & ContextJobEnvironment;

export async function advanceScheduledMemoryAutomation(db: D1Database, env: MemoryWorkerEnvironment) {
  if (env.DS_CONTEXT_BACKGROUND_ENABLED !== "true" || !commercialAdmissionEnabled(env)
    || !memoryManagementEnabled(env) || runtimePaused(env, "memory")) return;
  // The committed chat and cursor are the durable input. One source per
  // conversation and a wall-time budget allow the next sweep to catch up.
  const deadline = Date.now() + 160_000;
  for (const { userId, conversationId } of await readQueuedMemoryConversations(db)) {
    if (Date.now() >= deadline) return;
    try {
      const context = await backgroundActor(db, env, userId);
      if (!context) continue;
      const { actor, request, recheckGrant } = context;
      const { usage, eligibilitySnapshot, staff } = await qualifiedMemoryUsage(request, env, db, actor);
      const wallet = staff ? undefined : automaticMemoryFunding(env, new URL(request.url).origin, actor, usage, eligibilitySnapshot);
      if (!staff && !wallet) continue;
      const runtime = createUnbilledMemoryRuntime(db, actor, env, null, { wallet, platformStaff: staff, recheckGrant });
      await advanceMemoryAutomation(db, actor, { ...env, DS_INTELLIGENT_MEMORY_RUNTIME: runtime }, conversationId, 1);
    } catch {
      console.error(JSON.stringify({ event: "ds_memory_scheduled_conversation_unavailable" }));
    }
  }
}
