import { aerisAdapter, mergePreviewAvailable, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { readSession } from "../auth/store";
import { digest, isOpaqueToken, readCookie, sessionCookie, unixTime } from "../auth/tokens";
import type { MergePreviewPlan, MergePreviewStatus } from "../contracts/ds-merge-preview";
import type { OwnershipActor } from "../ds-ownership/store";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { collectEvidence, readCandidates, type PreviewCandidates } from "./evidence";
import {
  advancePlan, closePlan, createPlan, maxSources, planChoice, planCreationLimited, readPlan,
  statement, statementVersion, type PlanChoice, type PlanRow,
} from "./store";

const prefix = "/api/ds-merge-preview/";
const operations = new Set(["status", "create", "acknowledge", "confirm", "cancel", "revoke"]);
const activeStates = new Set(["DRAFT", "ACKNOWLEDGED", "CONFIRMED"]);
const reply = (error: string, status: number) => apiJson({ error }, status);
const invalid = () => reply("INVALID_REQUEST", 400);
const changed = () => reply("MERGE_PREVIEW_CHANGED", 409);
const authRequired = () => reply("AUTHENTICATION_REQUIRED", 401);
const unavailable = () => reply("MERGE_PREVIEW_UNAVAILABLE", 503);

function exact(input: Record<string, unknown>, ...fields: string[]) {
  return Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));
}

function key(value: unknown): value is string {
  return value === "current" || isOpaqueToken(value);
}

function parseChoice(input: Record<string, unknown>): PlanChoice | null {
  const { sourceAccountKeys, keepAccountKey, configAccountKey } = input;
  if (!exact(input, "sourceAccountKeys", "keepAccountKey", "configAccountKey")
    || !Array.isArray(sourceAccountKeys) || !sourceAccountKeys.length || sourceAccountKeys.length > maxSources
    || !sourceAccountKeys.every(isOpaqueToken) || !key(keepAccountKey) || !key(configAccountKey)) return null;
  return { sourceAccountKeys, keepAccountKey, configAccountKey };
}

async function present(row: PlanRow | null, actor: OwnershipActor, candidates: PreviewCandidates): Promise<MergePreviewPlan | null> {
  if (!row) return null;
  const choice = planChoice(row);
  let state: MergePreviewPlan["state"] = row.state;
  let risks: string[] = row.privilegeBlock ? ["PRIVILEGED_ACCOUNT_REVIEW"] : [];
  if ((activeStates.has(row.state) || row.state === "NEEDS_REAUTHENTICATION") && row.expiresAt <= unixTime()) {
    state = "EXPIRED";
  } else if (activeStates.has(row.state)) {
    const evidence = await collectEvidence(actor, candidates, choice);
    risks = evidence?.risks ?? risks;
    if (!evidence || evidence.snapshotVersion !== row.snapshotVersion) state = "NEEDS_REAUTHENTICATION";
  }
  return { ...choice, id: row.id, state, expiresAt: row.expiresAt, snapshotVersion: row.snapshotVersion,
    statementVersion: row.statementVersion, statement, risks,
    confirmationBlocked: Boolean(row.privilegeBlock) || state === "NEEDS_REAUTHENTICATION" || state === "EXPIRED" };
}

async function respond(actor: OwnershipActor, context: string, candidates: PreviewCandidates, row: PlanRow | null) {
  const plan = await present(row, actor, candidates);
  return apiJson({
    userId: actor.userId, context, candidates: candidates.candidates.map(candidate => candidate.public),
    reauthenticationRequired: candidates.reauthenticationRequired || plan?.state === "NEEDS_REAUTHENTICATION", plan,
  } satisfies MergePreviewStatus);
}

async function prepare(db: D1Database, actor: OwnershipActor, candidates: PreviewCandidates, input: Record<string, unknown>) {
  const choice = parseChoice(input);
  if (!choice) return invalid();
  const evidence = await collectEvidence(actor, candidates, choice);
  if (!evidence) return reply("MERGE_PREVIEW_SOURCE_UNAVAILABLE", 409);
  const previous = await readPlan(db, actor);
  if (previous && activeStates.has(previous.state) && previous.expiresAt > unixTime()
    && previous.snapshotVersion !== evidence.snapshotVersion) {
    const previousView = await present(previous, actor, candidates);
    if (previousView?.state !== "NEEDS_REAUTHENTICATION"
      || !await closePlan(db, actor, previous.id, previous.state === "CONFIRMED" ? "REVOKED" : "CANCELLED")) return changed();
  }
  const row = await createPlan(db, actor, evidence);
  if (row) return row;
  const existing = await readPlan(db, actor);
  if (existing?.snapshotVersion === evidence.snapshotVersion && activeStates.has(existing.state) && existing.expiresAt > unixTime()) {
    return existing;
  }
  if (await planCreationLimited(db, actor)) return reply("MERGE_PREVIEW_RATE_LIMITED", 429);
  return changed();
}

export async function dsMergePreviewRoute(request: Request, env: AuthEnvironment, path: string) {
  const operation = path.slice(prefix.length);
  if (!operations.has(operation)) return reply("NOT_FOUND", 404);
  const reading = operation === "status";
  const method = reading ? "GET" : "POST";
  if (request.method !== method) return methodNotAllowed(method);
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const safeRead = request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site";
  if (!(reading ? safeRead : sameOriginMutation(request, url))) return reply("CSRF_REJECTED", 403);
  if (url.search || (reading && !await bodyIsEmpty(request))) return invalid();
  if (!mergePreviewAvailable(env, url)) return unavailable();
  const token = readCookie(request, sessionCookie);
  if (!isOpaqueToken(token)) return authRequired();
  const db = env.DB;
  const config = providerConfig(env, url);
  if (!db || !config) return unavailable();

  try {
    const tokenDigest = await digest(token);
    const context = await digest("ds-merge-preview-context-v1:" + tokenDigest);
    if (!reading && context !== request.headers.get("X-DS-Merge-Context")) return reply("MERGE_PREVIEW_CONTEXT_CHANGED", 409);
    const adapter = aerisAdapter(config);
    const closing = operation === "cancel" || operation === "revoke";
    const session = closing ? await readSession(db, tokenDigest) : await checkedSession(db, adapter, tokenDigest);
    if (!session) return authRequired();
    const actor = { ...session, tokenDigest };
    if (reading) {
      const candidates = await readCandidates(db, adapter, actor, context);
      return await respond(actor, context, candidates, await readPlan(db, actor));
    }
    const input = await readJsonObject(request, 4096).catch(() => null);
    if (!input) return invalid();
    if (closing) {
      if (!exact(input, "id") || !isOpaqueToken(input.id)) return invalid();
      const state = operation === "cancel" ? "CANCELLED" : "REVOKED";
      const row = await closePlan(db, actor, input.id, state) ?? await readPlan(db, actor);
      if (row?.id !== input.id || row.state !== state) return changed();
      // Closing the plan stays available even if its external authority is down.
      return await respond(actor, context, { candidates: [], reauthenticationRequired: false }, row);
    }
    if (operation === "create") {
      if (!parseChoice(input)) return invalid();
      const candidates = await readCandidates(db, adapter, actor, context);
      const row = await prepare(db, actor, candidates, input);
      return row instanceof Response ? row : await respond(actor, context, candidates, row);
    }

    const acknowledging = operation === "acknowledge";
    if (!(acknowledging ? exact(input, "id", "snapshotVersion", "statementVersion", "accepted") : exact(input, "id", "snapshotVersion", "confirmed"))
      || !isOpaqueToken(input.id) || !isOpaqueToken(input.snapshotVersion)
      || (acknowledging ? input.accepted !== true || input.statementVersion !== statementVersion : input.confirmed !== true)) return invalid();

    const row = await readPlan(db, actor);
    if (!row || row.id !== input.id || row.snapshotVersion !== input.snapshotVersion || row.expiresAt <= unixTime()) return changed();
    const next = acknowledging ? "ACKNOWLEDGED" : "CONFIRMED";
    if (row.state !== next && row.state !== (acknowledging ? "DRAFT" : "ACKNOWLEDGED")) return changed();

    const candidates = await readCandidates(db, adapter, actor, context);
    const evidence = await collectEvidence(actor, candidates, planChoice(row));
    if (!evidence || evidence.snapshotVersion !== row.snapshotVersion || row.expiresAt <= unixTime()) {
      return reply("MERGE_PREVIEW_SOURCE_UNAVAILABLE", 409);
    }
    if (!acknowledging && (evidence.privilegeBlock || row.privilegeBlock)) return reply("MERGE_PREVIEW_PRIVILEGED_ACCOUNT", 403);

    // Recheck local authorization and write the confirmation and audit in one SQLite statement.
    if (row.state === next) {
      const existing = await readPlan(db, actor);
      return existing?.id === row.id && existing.state === next
        ? await respond(actor, context, candidates, existing) : changed();
    }
    const saved = await advancePlan(db, actor, row, next);
    if (saved) return await respond(actor, context, candidates, saved);
    const concurrent = await readPlan(db, actor);
    return concurrent?.id === row.id && concurrent.state === next
      ? await respond(actor, context, candidates, concurrent) : changed();
  } catch {
    return unavailable();
  }
}
