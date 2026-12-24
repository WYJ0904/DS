import { accountMergeAvailable, aerisAdapter, providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { checkedSession } from "../auth/native-routes";
import { digest, isOpaqueToken, readCookie, sessionCookie } from "../auth/tokens";
import { executionStatementVersion, financePurpose, walletMergePurpose, type ArchiveSummary } from "../contracts/ds-account-merge";
import { hasWalletMergeSchema, readWalletMergeConsent, walletMergeConsent } from "../ds-wallet/merge";
import { apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject, sameOriginMutation } from "../http";
import { availableFinance, bridge, compensate, execute, MergeError, prepare, present, publicContext, status } from "./service";
import { history, historyText, readJob, testAccount, type MergeActor } from "./store";

const prefix = "/api/ds-account-merge/";
const operations = new Set(["status", "prepare", "renew", "execute", "cancel", "rollback", "finance-status",
  "finance-scope", "finance-consent", "finance-withdraw", "review-list", "review", "history", "history-text"]);
const kinds = new Set(["conversation", "message", "profile", "role", "conversation_memory",
  "branch", "branch_message", "attempt", "branch_attempt", "role_definition", "role_version", "role_default"]);
const reply = (error: string, status: number) => apiJson({ error }, status);
const invalid = () => reply("INVALID_REQUEST", 400);
const exact = (input: Record<string, unknown>, ...fields: string[]) =>
  Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));

export async function dsAccountMergeRoute(request: Request, env: AuthEnvironment, path: string) {
  const op = path.slice(prefix.length);
  if (!operations.has(op)) return reply("NOT_FOUND", 404);
  const reading = op === "status";
  const method = reading ? "GET" : "POST";
  if (request.method !== method) return methodNotAllowed(method);
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const safeRead = request.headers.get("X-DS-CSRF") === "1" && (origin === null || origin === url.origin)
    && request.headers.get("Sec-Fetch-Site") !== "cross-site";
  if (!(reading ? safeRead : sameOriginMutation(request, url))) return reply("CSRF_REJECTED", 403);
  if (url.search || (reading && !await bodyIsEmpty(request))) return invalid();
  const sandbox = env.DS_ACCOUNT_MERGE_SANDBOX;
  if (!isOpaqueToken(sandbox) || !accountMergeAvailable(env, url)) return reply("NOT_FOUND", 404);
  const token = readCookie(request, sessionCookie);
  if (!isOpaqueToken(token)) return reply("AUTHENTICATION_REQUIRED", 401);
  const db = env.DB;
  const config = providerConfig(env, url);
  if (!db || !config) return reply("MERGE_UNAVAILABLE", 503);
  const adapter = aerisAdapter(config);

  try {
    const tokenDigest = await digest(token);
    const session = await checkedSession(db, adapter, tokenDigest);
    if (!session) return reply("AUTHENTICATION_REQUIRED", 401);
    const actor: MergeActor = { ...session, tokenDigest, sandbox };
    if (!await testAccount(db, actor)) return reply("NOT_FOUND", 404);
    if (reading) return apiJson(await status(db, actor));
    if (request.headers.get("X-DS-Account-Merge-Context") !== await publicContext(actor)) return reply("MERGE_CONTEXT_CHANGED", 409);
    const input = await readJsonObject(request, 4096).catch(() => null);
    if (!input) return invalid();
    const { id, planId, snapshotVersion, clientKey, version, authorizationId, confirmed } = input;

    if (op === "prepare" || op === "renew") {
      const fresh = op === "prepare";
      if (!exact(input, "planId", "snapshotVersion", fresh ? "clientKey" : "id")
        || !isOpaqueToken(planId) || !isOpaqueToken(snapshotVersion)) return invalid();
      const key = fresh ? clientKey : id;
      if (!isOpaqueToken(key)) return invalid();
      const job = await prepare(db, adapter, actor, { planId, snapshotVersion, ...(fresh ? { clientKey: key } : { id: key }) });
      return apiJson({ job: await present(db, actor, job) });
    }
    if (!isOpaqueToken(id)) return invalid();
    if (op === "finance-scope" || op === "finance-withdraw" || op === "review-list") {
      if (!exact(input, "id")) return invalid();
      if (op === "finance-withdraw" && await hasWalletMergeSchema(db)) {
        await walletMergeConsent(db, actor, id, null, null);
      }
      const result = await bridge(adapter, op.replaceAll("-", "_").replace("finance_", ""), { id }, actor);
      if (op !== "finance-scope") return apiJson(result);
      const walletConsent = await hasWalletMergeSchema(db) ? await readWalletMergeConsent(db, actor, id) : null;
      return apiJson({ ...result, walletAvailable: walletConsent !== null, walletConsent });
    }
    if (op === "finance-consent") {
      const wallet = input.walletPurpose === walletMergePurpose;
      if (!exact(input, "id", "version", "purpose", "accepted", ...(wallet ? ["walletPurpose"] : [])) || !isOpaqueToken(version)
        || input.purpose !== financePurpose || input.accepted !== true) return invalid();
      const available = await hasWalletMergeSchema(db);
      if (wallet && !available) return reply("MERGE_UNAVAILABLE", 503);
      const result = await bridge(adapter, "consent", { id, version, purpose: financePurpose, accepted: true }, actor);
      if (available) {
        const expiry = result.expiresAt;
        if (wallet && (typeof expiry !== "number" || !Number.isSafeInteger(expiry))) return reply("AERIS_BRIDGE_INVALID", 503);
        if (!await walletMergeConsent(db, actor, id, version, wallet ? Number(expiry) : null)) {
          return reply("MERGE_AUTHORIZATION_CHANGED", 409);
        }
      }
      return apiJson({ ...result, walletConsent: available ? await readWalletMergeConsent(db, actor, id) : null });
    }
    if (op === "review") {
      if (!exact(input, "id", "conflict", "decision", "reason") || typeof input.conflict !== "string"
        || !/^[a-f0-9]{64}$/.test(input.conflict) || input.decision !== "KEEP_DISTINCT"
        || typeof input.reason !== "string" || input.reason.length > 240 || input.reason.trim().length < 8) return invalid();
      return apiJson(await bridge(adapter, "review", input, actor));
    }
    if (op === "history") {
      const page = input.page;
      if (!exact(input, "id", "page") || typeof page !== "number" || !Number.isSafeInteger(page) || page < 0 || page > 200) return invalid();
      return apiJson(await history(db, actor, id, page));
    }
    if (op === "history-text") {
      const { kind, record, offset } = input;
      if (!exact(input, "id", "kind", "record", "offset") || typeof kind !== "string" || !kinds.has(kind)
        || typeof record !== "string" || !record || record.length > 240
        || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > 1500000) return invalid();
      const result = await historyText(db, actor, id, kind as keyof ArchiveSummary, record, offset);
      return result ? apiJson(result) : reply("NOT_FOUND", 404);
    }
    if (op === "execute") {
      if (!exact(input, "id", "version", "authorizationId", "statementVersion", "confirmed") || !isOpaqueToken(version)
        || !isOpaqueToken(authorizationId) || input.statementVersion !== executionStatementVersion || confirmed !== true) return invalid();
      const job = await execute(db, adapter, actor, { id, version, authorizationId });
      return apiJson({ job: await present(db, actor, job) });
    }
    const job = await readJob(db, actor, id);
    if (!job) return reply("MERGE_NOT_FOUND", 404);
    if (op === "finance-status") {
      if (!exact(input, "id")) return invalid();
      return apiJson(await availableFinance(adapter, actor, job));
    }
    if (!exact(input, "id", "confirmed") || confirmed !== true) return invalid();
    const next = await compensate(db, adapter, actor, job, op === "cancel");
    return apiJson({ job: await present(db, actor, next) });
  } catch (failure) {
    if (failure instanceof MergeError) return reply(failure.code, failure.status);
    console.error(JSON.stringify({ event: "ds_account_merge_failed", operation: op }));
    return reply("MERGE_UNAVAILABLE", 503);
  }
}
