import { claimConsumerQuote } from "../ds-pricing/consumer-quote";
import { prepareCallSale, voiceSaleCaps, type PreparedCallSale } from "../ds-pricing/usage-sale";
import { accountEligibilityAvailable, accountEligibilityTerms, aerisAdapter, formalDsOrigin, providerConfig } from "../auth/native-aeris";
import { activeDsActor } from "../auth/store";
import { digest, unixTime } from "../auth/tokens";
import { walletChargeHeader } from "../contracts/ds-sale-quote";
import {
  productionVoiceConsentVersion, voiceConsentHeader, voiceLimits, voiceOptions, voiceRequestIdHeader,
  type ProductionVoiceConsent, type VoiceCapability, type VoiceChoice,
} from "../contracts/ds-voice";
import { finishUnbilledUsage, reserveUnbilledUsage } from "../ds-chat/account-usage";
import { readAdminRole } from "../ds-admin/actor";
import { walletDispatchError } from "../ds-chat/paid";
import { beginSupplierCall, finishSupplierCall, supplierIdentifier } from "../ds-usage/calls";
import { runtimePaused, type RuntimeSwitchEnvironment } from "../ds-security/switches";
import { GenerationError } from "../ds-chat/providers";
import { staffGeneration, type ChatQuotaEnvironment, type FreeScope } from "../ds-chat/quota";
import { webToolStaffStatement } from "../ds-chat/web-policy";
import { evaluateEligibility } from "../ds-eligibility/service";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { qualifiedUsageScope } from "../ds-intelligent-memory/unbilled-runtime";
import { directWalletCharging, readWalletSpendingPolicy, type WalletSpendingEnvironment, type WalletSpendingPolicy } from "../ds-wallet/spending";
import { beginAuthorizedWalletSupplierCall, finishWalletSupplierCall, type WalletSupplierReservation } from "../ds-wallet/supplier-call";
import { apiHeaders, apiJson, bodyIsEmpty, methodNotAllowed, readJsonObject } from "../http";
import { countVoiceCharacters, mediaType, readVoiceBody, VoiceError } from "./body";
import { deepSeekVoiceAdapter } from "./deepseek";
import { playableVoiceWav } from "./playable-wav";
import {
  claimProductionVoiceDispatch, readProductionVoiceConsent, readProductionVoiceGate, reserveProductionVoiceRequest,
  setProductionVoiceConsent, settleProductionVoiceRequest,
} from "./production-store";
import { readWavPcm, syntheticVoiceWav } from "./wav";

export type VoiceEnvironment = HistoryEnvironment & ChatQuotaEnvironment & WalletSpendingEnvironment & RuntimeSwitchEnvironment & {
  DS_TASK16_VOICE_PREVIEW_ENABLED?: string;
  DS_TASK16_PRODUCTION_VOICE_ENABLED?: string;
  DS_TASK16_PRODUCTION_DEEPSEEK_KEY?: string;
};

type VoiceInput = { operation: "asr"; audio: Uint8Array; billedSeconds: number }
  | { operation: "tts"; text: string; voice: VoiceChoice; submittedCharacters: number };
type VoiceActor = Awaited<ReturnType<typeof requireHistoryActor>>["actor"] & { termsVersion?: string };

const previewOrigin = "https://preview-19.example.invalid";
const previewIssuer = "https://preview-03.example.invalid";
const previewClient = "ds-task16-synthetic";
const utcDaySeconds = 86_400;
const maxDailyRequests = 20;
const maxSiteDailyRequests = 100;
const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

const disabled = () => new VoiceError("VOICE_DISABLED", 404);
const consentRequired = () => new VoiceError("VOICE_CONSENT_REQUIRED", 409);

function previewEnabled(env: VoiceEnvironment, url: URL) {
  if (env.DS_TASK16_VOICE_PREVIEW_ENABLED !== "true" || env.DS_AUTH_ORIGIN !== url.origin) return false;
  if (env.DS_ENV === "local") return url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return env.DS_ENV === "preview" && url.origin === previewOrigin
    && env.AERIS_ISSUER === previewIssuer && env.AERIS_CLIENT_ID === previewClient;
}

function productionKey(env: VoiceEnvironment) {
  const key = env.DS_TASK16_PRODUCTION_DEEPSEEK_KEY;
  return env.DS_TASK16_PRODUCTION_VOICE_ENABLED === "true" && typeof key === "string"
    && /^sk-[A-Za-z0-9_-]{16,128}$/u.test(key) ? key : undefined;
}

async function reservePreviewRequest(db: D1Database, actor: { userId: string; tokenDigest: string }) {
  const now = unixTime();
  const day = Math.floor(now / utcDaySeconds);
  const actorKey = await digest("ds-voice-preview-v1:" + day + ":" + actor.userId);
  const results = await db.batch([
    db.prepare("DELETE FROM ds_voice_preview_usage WHERE day<?").bind(day - 1),
    db.prepare("INSERT INTO ds_voice_preview_usage(day,actor_key,requests) SELECT ?4,?5,1 "
      + "WHERE " + activeDsActor + " AND " + staffGeneration
      + " AND (SELECT coalesce(sum(requests),0) FROM ds_voice_preview_usage WHERE day=?4)<?6 "
      + "ON CONFLICT(day,actor_key) DO UPDATE SET requests=requests+1 WHERE requests<?7")
      .bind(actor.tokenDigest, now, actor.userId, day, actorKey, maxSiteDailyRequests, maxDailyRequests),
  ]);
  if (results[1].meta.changes !== 1) {
    if (!await db.prepare("SELECT 1 WHERE " + activeDsActor + " AND " + staffGeneration)
      .bind(actor.tokenDigest, now, actor.userId).first()) throw disabled();
    throw new VoiceError("VOICE_RATE_LIMIT", 429, (day + 1) * utcDaySeconds - now);
  }
}

async function requestVoiceText(request: Request, signal: AbortSignal) {
  const invalid = new VoiceError("VOICE_INVALID_TEXT", 400);
  if (mediaType(request) !== "application/json") throw invalid;
  const raw = await readVoiceBody(request, voiceLimits.maxTextRequestBytes, new VoiceError("VOICE_TEXT_LIMIT", 413), signal);
  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw)); } catch { throw invalid; }
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 2
    || !("text" in data) || !("voice" in data) || typeof data.text !== "string"
    || !voiceOptions.some(option => option === data.voice) || !data.text.trim()) throw invalid;
  const characters = countVoiceCharacters(data.text, voiceLimits.maxTextCharacters, true);
  if (characters < 0) throw invalid;
  if (characters > voiceLimits.maxTextCharacters) throw new VoiceError("VOICE_TEXT_LIMIT", 413);
  return { text: data.text, voice: data.voice as VoiceChoice, submittedCharacters: characters };
}

async function readVoiceInput(request: Request, transcribe: boolean): Promise<VoiceInput> {
  if (!["identity", null].includes(request.headers.get("Content-Encoding"))) {
    throw new VoiceError(transcribe ? "VOICE_INVALID_AUDIO" : "VOICE_INVALID_TEXT", 400);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(transcribe ? 600_000 : 30_000)]);
  if (transcribe) {
    if (mediaType(request) !== "audio/wav") throw new VoiceError("VOICE_INVALID_AUDIO", 400);
    const audio = await readVoiceBody(request, voiceLimits.maxAudioBytes, new VoiceError("VOICE_AUDIO_LIMIT", 413), signal);
    const pcmBytes = readWavPcm(audio).byteLength;
    signal.throwIfAborted();
    return { operation: "asr", audio, billedSeconds: Math.ceil(pcmBytes / (voiceLimits.sampleRate * 2)) };
  }
  const value = await requestVoiceText(request, signal);
  signal.throwIfAborted();
  return { operation: "tts", ...value };
}

async function assertProductionEligibility(db: D1Database, actor: VoiceActor, env: VoiceEnvironment, url: URL) {
  const identity = providerConfig(env, url);
  if (!identity || !accountEligibilityAvailable(env, url)) throw disabled();
  const result = await evaluateEligibility(db, aerisAdapter(identity), actor, { terms: accountEligibilityTerms(env) });
  if (!result) throw new VoiceError("SESSION_INVALID", 401);
  if (result.decision.status !== "READY") throw new VoiceError("ELIGIBILITY_REQUIRED", 403);
}

async function changeProductionConsent(request: Request, db: D1Database, actor: VoiceActor,
  key: string | undefined, env: VoiceEnvironment, url: URL) {
  const input = await readJsonObject(request, 256).catch(() => null);
  if (!input || Object.keys(input).length !== 2 || typeof input.accepted !== "boolean") {
    throw new VoiceError("INVALID_REQUEST", 400);
  }
  if (input.version !== productionVoiceConsentVersion) throw consentRequired();
  if (input.accepted) {
    if (!key) throw disabled();
    if (env.DS_PLATFORM_USAGE_ONLY === "true") await qualifiedUsageScope(request, env, db, actor);
    else {
      if (!await webToolStaffStatement(db, actor.userId).first()) throw disabled();
      await assertProductionEligibility(db, actor, env, url);
    }
  }
  const result = await setProductionVoiceConsent(db, actor, productionVoiceConsentVersion, input.accepted, env.DS_PLATFORM_USAGE_ONLY === "true");
  return apiJson({ version: productionVoiceConsentVersion, accepted: result.accepted } satisfies ProductionVoiceConsent);
}

function listPriceReservation(input: VoiceInput) {
  // Published non-promotional rates in each currency. Count every submitted
  // UTF-16 unit at the maximum character weight, before Markdown filtering.
  if (input.operation === "asr") {
    return { usdMicros: Math.ceil(input.billedSeconds * 116_000 / 3600), cnyMicros: Math.ceil(input.billedSeconds * 780_000 / 3600) };
  }
  const billedCharacters = input.text.length * 2;
  return { usdMicros: billedCharacters * 45, cnyMicros: billedCharacters * 300 };
}

function wavResponse(wav: Uint8Array<ArrayBuffer>) {
  return new Response(wav, { headers: { ...apiHeaders, "Content-Type": "audio/wav", "Content-Length": String(wav.byteLength) } });
}

async function dispatchVoice(db: D1Database, actor: VoiceActor, input: VoiceInput, key: string,
  requestId: string, signal: AbortSignal, options: {
    scope: FreeScope | null; staff: boolean; usageOnly: boolean; supplierControlled: boolean; sale?: PreparedCallSale;
    paid?: { env: WalletSpendingEnvironment; policy: WalletSpendingPolicy; sale: PreparedCallSale };
  }) {
  const { scope, staff, usageOnly, supplierControlled, sale, paid } = options;
  signal.throwIfAborted();
  const activity = input.operation === "asr" ? "voice_asr" : "voice_tts";
  const saleCaps = voiceSaleCaps(activity, input.operation === "asr" ? input.billedSeconds : input.submittedCharacters);
  const supplierCaps = input.operation === "tts" ? voiceSaleCaps(activity, input.text.length * 2) : undefined;
  const reservation = supplierControlled ? await reserveProductionVoiceRequest(db, actor, {
    requestId, version: productionVoiceConsentVersion, operation: input.operation, ...listPriceReservation(input),
  }, Boolean(paid), Boolean(paid?.policy.unlimitedTestFunds)) : null;
  const sourceId = reservation?.requestId ?? await reserveUnbilledUsage(db, actor, { activity, provider: "deepseek",
    key: requestId, scope, tokenHold: 0 });
  const id = "voice_" + sourceId;
  let dispatched = false;
  let recorded = false;
  let wallet: WalletSupplierReservation | undefined;
  let supplierRequestId: string | undefined;
  const adapter = deepSeekVoiceAdapter(key, async (url, init) => {
    signal.throwIfAborted();
    const call = { id, accountId: actor.userId, requestId, sourceId, provider: "deepseek", activity, model: null } as const;
    if (paid) {
      try {
        const result = await beginAuthorizedWalletSupplierCall(db, actor, call, saleCaps, {
          env: paid.env, policy: paid.policy, lockedSale: paid.sale, giftEligible: !paid.policy.termsVersion,
          supplierCaps, signal: init?.signal ?? signal,
          recheck: async () => {
            if (!reservation) return false;
            await claimProductionVoiceDispatch(db, actor, reservation, true);
            return true;
          },
        });
        if (result.status !== "dispatched") throw walletDispatchError(result.status);
        wallet = result.reservation;
      } catch (error) {
        if (error instanceof GenerationError) throw new VoiceError(error.code, error.status, error.retryAfter);
        throw error;
      }
    } else {
      if (reservation) await claimProductionVoiceDispatch(db, actor, reservation);
      else if (!(await readProductionVoiceConsent(db, actor, productionVoiceConsentVersion)).accepted) throw consentRequired();
      await beginSupplierCall(db, { ...call, funding: staff ? (usageOnly ? "platform_sponsored" : "admin_supplier") : "free",
        reservationId: reservation?.requestId, sale, saleCaps, supplierCaps });
      recorded = true;
      if (staff && !await readAdminRole(db, actor)) throw new VoiceError("CHAT_ACCESS_CHANGED", 409);
      init?.signal?.throwIfAborted();
    }
    dispatched = true;
    const response = await fetch(url, init);
    const header = supplierIdentifier(response.headers.get("x-request-id"), [key]);
    if (header && /^[A-Za-z0-9_.:-]{1,128}$/u.test(header)) supplierRequestId = header;
    return response;
  });
  let finalized = false;
  let streamCanceled = false;
  const finish = async (status: "completed" | "failed" | "canceled", durationMs?: number | null) => {
    if (finalized) return;
    const rawUsage = input.operation === "tts"
      ? { submitted_characters: input.submittedCharacters, filter_markdown: true }
      : durationMs != null ? { duration_ms: durationMs } : undefined;
    const measuredDuration = input.operation === "asr" && durationMs != null && durationMs > 0 && durationMs <= input.billedSeconds * 1000;
    const meters = measuredDuration ? [{ meter: "audio_duration", unit: "second", units: String(Math.ceil(durationMs! / 1000)) }] : [];
    const evidence = { status, requestId: supplierRequestId, rawUsage, meters,
      ...(status === "completed" && input.operation === "tts" ? { submittedTtsCharacters: input.submittedCharacters } : {}) };
    if (wallet) await finishWalletSupplierCall(db, wallet, evidence);
    else if (recorded) await finishSupplierCall(db, id, evidence);
    if (reservation) {
      await settleProductionVoiceRequest(db, reservation, status === "completed" ? "succeeded" : dispatched ? "unknown" : "failed");
    } else {
      const state = !dispatched ? "released" : meters.length ? "settled" : "reconciliation_required";
      await finishUnbilledUsage(db, sourceId, state, { supplierRequestId,
        usage: meters.map(({ meter, unit, units }) => ({ meter: { meter, unit }, units })) });
    }
    finalized = true;
  };
  try {
    signal.throwIfAborted();
    if (input.operation === "asr") {
      const receipt = await adapter.transcribeWithReceipt(input.audio, signal);
      supplierRequestId = receipt.supplierRequestId ?? supplierRequestId;
      await finish("completed", receipt.durationMs);
      return apiJson({ text: receipt.text });
    }
    const wav = await adapter.synthesize(input.text, input.voice, signal);
    if (!usageOnly) {
      const response = wavResponse(await playableVoiceWav(wav, signal));
      await finish("completed");
      return response;
    }
    const reader = wav.getReader();
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (!chunk.done) return controller.enqueue(chunk.value);
          await finish(streamCanceled ? "canceled" : "completed");
          controller.close();
        } catch (error) {
          await finish(signal.aborted ? "canceled" : "failed").catch(() => undefined);
          controller.error(error);
        }
      },
      async cancel(reason) {
        streamCanceled = true;
        await reader.cancel(reason).catch(() => undefined);
        await finish("canceled");
      },
    }), { headers: { ...apiHeaders, "Content-Type": "audio/wav" } });
  } catch (error) {
    await finish(signal.aborted ? "canceled" : "failed").catch(() => undefined);
    throw error;
  }
}

export async function voiceRoute(request: Request, env: VoiceEnvironment, path: string) {
  const url = new URL(request.url);
  const formal = env.DS_ENV === "production" && env.DS_AUTH_ORIGIN === formalDsOrigin && url.origin === formalDsOrigin;
  const key = formal ? productionKey(env) : undefined;
  const preview = previewEnabled(env, url);
  const consent = formal && path === "/api/voice/consent";
  const usageOnly = formal && env.DS_PLATFORM_USAGE_ONLY === "true";
  if (!preview && !key && !consent) return apiJson({ error: "VOICE_DISABLED" }, 404);
  const capability = path === "/api/voice";
  const transcribe = path === "/api/voice/transcribe";
  if (!capability && !consent && !transcribe && path !== "/api/voice/synthesize") return apiJson({ error: "NOT_FOUND" }, 404);
  const method = capability ? "GET" : "POST";
  if (consent ? request.method !== "GET" && request.method !== "POST" : request.method !== method) {
    return methodNotAllowed(consent ? "GET, POST" : method);
  }
  if (url.search) return apiJson({ error: "INVALID_REQUEST" }, 400);
  try {
    const { db, actor } = await requireHistoryActor(request, env);
    if (consent) {
      if (request.method === "GET") {
        if (!await bodyIsEmpty(request)) return apiJson({ error: "INVALID_REQUEST" }, 400);
        const result = await readProductionVoiceConsent(db, actor, productionVoiceConsentVersion);
        return apiJson({ version: productionVoiceConsentVersion, accepted: result.accepted } satisfies ProductionVoiceConsent);
      }
      return await changeProductionConsent(request, db, actor, key, env, url);
    }
    if (runtimePaused(env, "voice", { provider: "deepseek" })) throw disabled();
    const staff = Boolean(await webToolStaffStatement(db, actor.userId).first());
    if (!usageOnly && !staff) throw disabled();
    if (!key) {
      if (capability) {
        if (!await bodyIsEmpty(request)) return apiJson({ error: "INVALID_REQUEST" }, 400);
        await db.prepare("SELECT requests FROM ds_voice_preview_usage LIMIT 1").first();
        return apiJson({ enabled: true, mode: "synthetic" } satisfies VoiceCapability);
      }
      const input = await readVoiceInput(request, transcribe);
      await reservePreviewRequest(db, actor);
      return input.operation === "asr" ? apiJson({ text: "合成验收转写示例" }) : wavResponse(syntheticVoiceWav(input.voice));
    }

    const walletCharge = usageOnly && env.DS_WALLET_CHARGING_ENABLED === "true" && !staff;
    const supplierControlled = !usageOnly || env.DS_WALLET_CHARGING_ENABLED === "true";
    const scope = usageOnly && !walletCharge ? await qualifiedUsageScope(request, env, db, actor) : null;
    if (usageOnly && !walletCharge && !scope && !staff) throw new VoiceError("CHAT_ACCESS_CHANGED", 409);
    if (!usageOnly || walletCharge) await assertProductionEligibility(db, actor, env, url);
    const direct = directWalletCharging(env);
    const voiceActor: VoiceActor = direct ? { ...actor, termsVersion: accountEligibilityTerms(env).version } : actor;
    const gate = supplierControlled ? await readProductionVoiceGate(db, voiceActor, productionVoiceConsentVersion, walletCharge)
      : { enabled: true, consented: (await readProductionVoiceConsent(db, actor, productionVoiceConsentVersion)).accepted };
    if (!gate.enabled) throw disabled();
    if (capability) {
      if (!await bodyIsEmpty(request)) return apiJson({ error: "INVALID_REQUEST" }, 400);
      return apiJson({ enabled: true, mode: "production", consentVersion: productionVoiceConsentVersion,
        consentAccepted: gate.consented, ...(walletCharge ? { walletCharge: true } as const : {}) } satisfies VoiceCapability);
    }
    if (!gate.consented || !direct && request.headers.get(voiceConsentHeader) !== productionVoiceConsentVersion) throw consentRequired();
    const requestId = request.headers.get(voiceRequestIdHeader);
    if (!requestId || !requestIdPattern.test(requestId)) throw new VoiceError("INVALID_REQUEST", 400);
    const input = await readVoiceInput(request, transcribe);
    const activity = input.operation === "asr" ? "voice_asr" : "voice_tts";
    const upperUnits = input.operation === "asr" ? input.billedSeconds : input.submittedCharacters;
    const intent = request.headers.get(walletChargeHeader);
    if (walletCharge ? intent !== "1" && !(direct && intent === null) : intent !== null) throw new VoiceError("WALLET_AUTHORIZATION_REQUIRED", 403);
    const policy = walletCharge ? await readWalletSpendingPolicy(db, actor, env) : null;
    if (walletCharge && !policy?.enabled) throw new VoiceError("WALLET_AUTHORIZATION_REQUIRED", 403);
    const caps = voiceSaleCaps(activity, upperUnits);
    const quoted = await claimConsumerQuote(db, actor, request, activity, requestId, null, caps, policy?.revision);
    const sale = quoted ?? (direct && walletCharge ? await prepareCallSale(db, actor.userId, caps, Date.now()) ?? undefined : undefined);
    if (walletCharge && !sale?.maximum) throw new VoiceError(direct ? "PRICE_QUOTE_UNAVAILABLE" : "WALLET_QUOTE_REQUIRED", 409);
    return await dispatchVoice(db, voiceActor, input, key, requestId, request.signal, {
      scope, staff, usageOnly, supplierControlled, sale, paid: policy && sale ? { env, policy, sale } : undefined,
    });
  } catch (error) {
    if (error instanceof GenerationError || error instanceof VoiceError) {
      return apiJson({ error: error.code }, error.status,
        error.retryAfter === undefined ? apiHeaders : { ...apiHeaders, "Retry-After": String(error.retryAfter) });
    }
    return apiJson({ error: "VOICE_UNAVAILABLE" }, 503);
  }
}
