import { activeDsActor } from "../auth/store";
import { unixTime } from "../auth/tokens";
import { readAdminRole } from "../ds-admin/actor";
import { exactRatio } from "../contracts/ds-pricing";
import { saleQuoteHeader, walletChargeHeader, type PublicSaleQuote } from "../contracts/ds-sale-quote";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { isId, owner, uuidPattern } from "../ds-history/store";
import { resolveChatModel, type ResolvedModel } from "../ds-models/store";
import { formatCnyAmount } from "../ds-pricing/quote";
import { prepareCallSale, type PreparedCallSale } from "../ds-pricing/usage-sale";
import { withWalletPaidTools } from "../ds-tools/production-admission";
import { runtimePaused, type RuntimeSwitchEnvironment } from "../ds-security/switches";
import { directWalletCharging, readWalletSpendingPolicy, type WalletSpendingEnvironment } from "../ds-wallet/spending";
import { formatWalletDebitCeiling } from "../ds-wallet/supplier-quote";
import { apiJson } from "../http";
import { identifyChatFileName } from "./formats";
import { requireStorageWrite } from "./shared-storage";
import { readLibraryFile } from "./library";
import type { ChatFileEnvironment } from "./store";
import { attachmentIntakeOperation, unifiedFileByteLimit } from "./unified-results";
import { attachmentIntakeCaps, type UnifiedAttachmentPorts } from "./unified-provider";
import { stagedVideoName, videoCaptureAvailable } from "./video-upload";

type UploadQuoteEnvironment = ChatFileEnvironment & WalletSpendingEnvironment & RuntimeSwitchEnvironment;
type UploadModel = Pick<ResolvedModel, "id" | "provider" | "externalId" | "revision" | "credentialRevision">;
type UploadScope = { conversationId: string; name: string; bytes: number; libraryId?: string };
type IntakeSale = PreparedCallSale & { uploadScope: StoredScope };
type StoredScope = UploadScope & { modelRevision: number; credentialRevision: number };
const invalid = () => new GenerationError("INVALID_REQUEST", 400);
const unavailable = () => new GenerationError("PRICE_QUOTE_SCOPE_UNAVAILABLE", 409);
const expired = () => new GenerationError("PRICE_QUOTE_EXPIRED", 409);
const unauthorized = () => new GenerationError("WALLET_AUTHORIZATION_REQUIRED", 403);
const internalRequestId = (uploadId: string) => "upload:" + uploadId;

function scopeSnapshot(input: UploadScope, model: UploadModel): StoredScope {
  return { conversationId: input.conversationId, name: identifyChatFileName(input.name).name, bytes: input.bytes,
    ...(input.libraryId ? { libraryId: input.libraryId } : {}), modelRevision: model.revision,
    credentialRevision: model.credentialRevision };
}

export async function issueUploadQuote(request: Request, env: UploadQuoteEnvironment, db: D1Database, actor: EligibilityActor,
  body: Record<string, unknown>) {
  const { requestId, conversationId, modelId, name, bytes, libraryId, payment } = body;
  if (body.activity !== "file_upload" || payment !== "wallet" || Object.keys(body).length !== (libraryId === undefined ? 7 : 8)
    || typeof requestId !== "string" || !uuidPattern.test(requestId) || !isId(conversationId)
    || !isId(modelId) || modelId.length > 128 || typeof name !== "string" || typeof bytes !== "number"
    || !Number.isSafeInteger(bytes) || bytes <= 0 || (libraryId !== undefined && (typeof libraryId !== "string" || !uuidPattern.test(libraryId)))) {
    throw invalid();
  }
  if (env.DS_WALLET_CHARGING_ENABLED !== "true" || env.DS_PLATFORM_USAGE_ONLY !== "true" || await readAdminRole(db, actor)) {
    throw unauthorized();
  }
  const file = identifyChatFileName(name);
  const operation = attachmentIntakeOperation(file.format);
  if (!operation || bytes > unifiedFileByteLimit(file.format, true, true)) throw unavailable();
  const model = await resolveChatModel(db, env, actor, modelId);
  if (!model || runtimePaused(env, "files", model)
    || runtimePaused(env, "files", { provider: "deepseek", externalId: operation === "parse" ? "deepseek-flash" : null })) throw unavailable();
  const policy = await readWalletSpendingPolicy(db, actor, env);
  if (!policy?.enabled) throw unauthorized();
  if (libraryId) {
    await requireStorageWrite(db, env, actor);
    const stored = await readLibraryFile(db, actor, libraryId);
    if (stored.name.normalize("NFC").trim() !== file.name || stored.bytes !== bytes) throw unavailable();
  }

  const at = Date.now();
  const sale = await prepareCallSale(db, actor.userId,
    attachmentIntakeCaps(operation).map(({ meter, maxUnits }) => ({ meter, units: maxUnits })), at);
  if (!sale?.maximum) throw unavailable();
  const expiresAt = Math.min(sale.validUntil, at + 5 * 60_000);
  const quoteId = crypto.randomUUID();
  const uploadScope = scopeSnapshot({ conversationId, name: file.name, bytes, libraryId }, model);
  const actorArgs = [actor.tokenDigest, unixTime(), actor.userId] as const;
  request.signal.throwIfAborted();
  const [, inserted] = await db.batch([
    db.prepare("DELETE FROM ds_consumer_quotes WHERE account_id=? AND expires_at<=?").bind(actor.userId, at),
    db.prepare(`INSERT INTO ds_consumer_quotes(id,account_id,request_id,activity,model_id,expires_at,sale_json,wallet_spending_revision)
      SELECT ?5,?3,?6,'chat',?7,?8,?9,?10 WHERE EXISTS (SELECT 1 FROM conversations c
        WHERE c.id=?4 AND ${owner} AND c.archived_at IS NULL AND c.deleted_at IS NULL)
      ON CONFLICT(account_id,activity,request_id) DO UPDATE SET id=excluded.id,model_id=excluded.model_id,
        expires_at=excluded.expires_at,sale_json=excluded.sale_json,wallet_spending_revision=excluded.wallet_spending_revision
      WHERE ds_consumer_quotes.claimed_at IS NULL RETURNING id`)
      .bind(...actorArgs, conversationId, quoteId, internalRequestId(requestId), model.id, expiresAt,
        JSON.stringify({ ...sale, validUntil: expiresAt, uploadScope } satisfies IntakeSale), policy.revision),
  ]);
  if (!inserted.results.length) throw expired();
  return apiJson({ quoteId, currency: "CNY", expiresAt, payment: "wallet", estimatedAmount: null,
    maximumAmount: formatWalletDebitCeiling(sale.maximum), lines: sale.lines.flatMap(({ reference, units, amount }) => {
      if (units === null || !amount) return [];
      return [{ meter: reference.meter, maximumUnits: units, priceVersion: reference.priceVersion, fxVersion: reference.fxVersion,
        unitPriceYuan: formatCnyAmount({ currency: amount.currency,
          minorUnits: exactRatio(BigInt(amount.minorUnits.numerator), BigInt(amount.minorUnits.denominator) * BigInt(units)) }),
        maximumAmount: formatCnyAmount(amount) }];
    }),
  } satisfies PublicSaleQuote);
}

export async function claimUploadToolPorts(request: Request, env: UploadQuoteEnvironment, db: D1Database, actor: EligibilityActor,
  input: UploadScope & { uploadId: string; model: UploadModel }, ports?: UnifiedAttachmentPorts): Promise<UnifiedAttachmentPorts | undefined> {
  const payment = request.headers.get(walletChargeHeader), quoteId = request.headers.get(saleQuoteHeader);
  // Staging a video evidence package is local; its analysis is metered at chat time.
  if (payment === null && quoteId === null && videoCaptureAvailable(env, actor) && stagedVideoName(input.name)) return ports;
  const direct = directWalletCharging(env);
  const automaticPrice = direct && payment === null && quoteId === null;
  const operation = attachmentIntakeOperation(identifyChatFileName(input.name).format);
  if (payment === null && quoteId === null && (!direct || !operation || await readAdminRole(db, actor))) return ports;
  if (!automaticPrice && (payment !== "1" || !quoteId || !uuidPattern.test(quoteId))) throw invalid();
  if (env.DS_WALLET_CHARGING_ENABLED !== "true" || env.DS_PLATFORM_USAGE_ONLY !== "true"
    || ports?.charging.mode !== "production_platform_sponsored" || ports.charging.staff
    || !direct && !ports.charging.unbilled?.scope) throw unauthorized();
  if (!operation || runtimePaused(env, "files", input.model)
    || runtimePaused(env, "files", { provider: "deepseek", externalId: operation === "parse" ? "deepseek-flash" : null })) throw unavailable();
  const policy = await readWalletSpendingPolicy(db, actor, env);
  if (!policy?.enabled) throw unauthorized();
  const scope = scopeSnapshot(input, input.model);
  const at = Date.now();
  const stored = automaticPrice ? null : await db.prepare(`UPDATE ds_consumer_quotes SET claimed_at=?7
    WHERE account_id=?3 AND id=?4 AND request_id=?5 AND model_id=?6 AND activity='chat'
      AND expires_at>?7 AND claimed_at IS NULL AND wallet_spending_revision=?8
      AND json_extract(sale_json,'$.uploadScope')=json(?9) AND ${activeDsActor}
      AND EXISTS(SELECT 1 FROM conversations c WHERE c.id=?10 AND ${owner} AND c.archived_at IS NULL AND c.deleted_at IS NULL)
    RETURNING sale_json`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, quoteId, internalRequestId(input.uploadId), input.model.id,
      at, policy.revision, JSON.stringify(scope), input.conversationId).first<string>("sale_json");
  if (!automaticPrice && !stored) throw expired();
  const sale = stored ? JSON.parse(stored) as IntakeSale : await prepareCallSale(db, actor.userId,
    attachmentIntakeCaps(operation).map(({ meter, maxUnits }) => ({ meter, units: maxUnits })), at);
  if (!sale?.maximum) throw unavailable();
  const charging = withWalletPaidTools(ports.charging, {
    env, policy, giftEligible: !direct, lockedSales: { [operation]: sale }, ...(!direct ? { freeFirst: true } : {}),
    checkEligibility: attribution => Promise.resolve(attribution.key === input.uploadId && attribution.operation === operation),
  });
  if (!charging) throw unauthorized();
  return { ...ports, charging };
}
