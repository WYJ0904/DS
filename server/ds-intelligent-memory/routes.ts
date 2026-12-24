import {
  isIntelligentMemoryId, isIntelligentMemoryRevision, isIntelligentMemoryText, parseIntelligentMemorySource,
} from "../contracts/ds-intelligent-memory";
import { memoryAutomationPath, type MemoryAutomationTaskView } from "../contracts/ds-memory-automation";
import { commercialEligibilityTerms } from "../contracts/ds-eligibility";
import { HistoryError, requireHistoryActor } from "../ds-history/auth";
import { ensureMemoryDefaults } from "../ds-memory/defaults";
import { runtimePaused } from "../ds-security/switches";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import {
  advanceMemoryAutomation, independentMemoryRuntime, processIntelligentMemorySource, type MemoryRuntimeEnvironment,
} from "./automation";
import {
  decideMemoryProposal, listMemoryChanges, listMemoryProposals, undoMemoryChange,
} from "./operations";
import {
  hasMemoryManagementSchema, memoryManagementEnabled, memoryAutomationModels, parseMemoryAutomationSettings,
  readMemoryAutomationSettings, writeMemoryAutomationSettings,
} from "./settings";
import { listMemoryTasks } from "./tasks";
import { automaticMemoryFunding, createUnbilledMemoryRuntime, qualifiedMemoryUsage } from "./unbilled-runtime";
import type { WalletSpendingEnvironment } from "../ds-wallet/spending";

const pathId = "([0-9a-f-]{36})";
const suggestion = new RegExp("^" + memoryAutomationPath + "/suggestions/" + pathId + "$", "u");
const revision = new RegExp("^" + memoryAutomationPath + "/revisions/" + pathId + "/undo$", "u");
const cancelTask = new RegExp("^" + memoryAutomationPath + "/tasks/([a-f0-9]{64})/cancel$", "u");

function invalid(): never {
  throw new HistoryError("INVALID_REQUEST", 400);
}

export async function intelligentMemoryRoute(request: Request, env: MemoryRuntimeEnvironment & WalletSpendingEnvironment, path: string) {
  if (!memoryManagementEnabled(env)) return apiJson({ error: "INTELLIGENT_MEMORY_DISABLED" }, 404);
  const suggestionId = suggestion.exec(path)?.[1];
  const revisionId = revision.exec(path)?.[1];
  const taskId = cancelTask.exec(path)?.[1];
  const subpath = path.slice(memoryAutomationPath.length);
  const overview = subpath === "";
  const mutation = subpath === "/settings" || subpath === "/sources" || subpath === "/extract" || suggestionId || revisionId || taskId;
  if (!overview && !mutation) return apiJson({ error: "NOT_FOUND" }, 404);
  if (request.method !== (overview ? "GET" : "POST")) return methodNotAllowed(overview ? "GET" : "POST");
  try {
    if (new URL(request.url).search || (overview && !await bodyIsEmpty(request))) invalid();
    const { db, actor } = await requireHistoryActor(request, env);
    if (!await hasMemoryManagementSchema(db)) return apiJson({ error: "INTELLIGENT_MEMORY_DISABLED" }, 404);
    const usageOnly = env.DS_PLATFORM_USAGE_ONLY === "true";
    const flash = env.DS_TERMS_VERSION === commercialEligibilityTerms.version;
    const paused = runtimePaused(env, "memory");
    await ensureMemoryDefaults(db, actor, env);
    if (paused && (subpath === "/sources" || subpath === "/extract")) {
      return apiJson({ error: "INTELLIGENT_MEMORY_DISABLED" }, 503);
    }
    if ((usageOnly || flash) && (subpath === "/sources" || subpath === "/extract" || taskId)) {
      const qualified = await qualifiedMemoryUsage(request, env, db, actor);
      const wallet = qualified.staff ? undefined :
        automaticMemoryFunding({ ...env, DB: db }, new URL(request.url).origin, actor, qualified.usage, qualified.eligibilitySnapshot);
      env = { ...env, DS_INTELLIGENT_MEMORY_RUNTIME: createUnbilledMemoryRuntime(db, actor, env, flash ? null : qualified.scope,
        { wallet, platformStaff: qualified.staff }) };
    }
    const runtime = independentMemoryRuntime(env);
    if (overview) {
      const [settings, proposals, revisions, tasks, models] = await Promise.all([
        readMemoryAutomationSettings(db, actor), listMemoryProposals(db, actor), listMemoryChanges(db, actor),
        listMemoryTasks(db, actor.userId), memoryAutomationModels(db, actor, env),
      ]);
      const taskViews: MemoryAutomationTaskView[] = tasks.flatMap(task => task.task === "interpret" || task.task === "extract" ? [{
        id: task.id, status: task.status, kind: task.task, modelId: task.model, createdAt: new Date(task.createdAt).toISOString(),
        errorCode: task.reason,
      }] : []);
      return apiJson({ settings, proposals, revisions, tasks: taskViews, models, flash,
        independentAvailable: !paused && (usageOnly || flash || Boolean(runtime)) });
    }
    const body = await readJsonObject(request, 3072).catch(invalid);
    if (subpath === "/settings") {
      const input = parseMemoryAutomationSettings(body);
      return apiJson({ settings: await writeMemoryAutomationSettings(db, actor, env,
        flash ? { ...input, modelId: "current", allowCrossProvider: false } : input) });
    }
    if (subpath === "/sources") {
      const { source, ...extra } = body;
      const origin = parseIntelligentMemorySource(source);
      if (Object.keys(extra).length || !origin) invalid();
      return apiJson(await processIntelligentMemorySource(db, actor, env, origin, "interpret"));
    }
    if (subpath === "/extract") {
      const { conversationId, ...extra } = body;
      if (Object.keys(extra).length || !isIntelligentMemoryId(conversationId)) invalid();
      return apiJson(await advanceMemoryAutomation(db, actor, env, conversationId));
    }
    if (taskId && Object.keys(body).length === 0) {
      await readMemoryAutomationSettings(db, actor);
      const status = await runtime?.cancel?.(actor.userId, taskId);
      if (!status) return apiJson({ error: "MEMORY_TASK_UNAVAILABLE" }, 404);
      return apiJson({ id: taskId, status });
    }
    if (isIntelligentMemoryId(suggestionId)) {
      const { version, action, content, ...extra } = body;
      if (Object.keys(extra).length || !isIntelligentMemoryRevision(version)
        || (action !== "accept" && action !== "reject" && action !== "edit")
        || (action === "edit" ? !isIntelligentMemoryText(content) : content !== undefined)) invalid();
      return apiJson(await decideMemoryProposal(db, actor, suggestionId, version, action === "reject" ? "reject" : "accept",
        action === "edit" ? content as string : undefined));
    }
    if (isIntelligentMemoryId(revisionId) && Object.keys(body).length === 0) {
      return apiJson(await undoMemoryChange(db, actor, revisionId));
    }
    invalid();
  } catch (error) {
    if (error instanceof HistoryError) return apiJson({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: "ds_intelligent_memory_unavailable" }));
    return apiJson({ error: "INTELLIGENT_MEMORY_UNAVAILABLE" }, 503);
  }
}
