import { apiJson } from "../http";

export type ConfigControlInput = Record<string, unknown> & { issuer: string; subject: string };

const err = (code: string, status = 400, detail?: string) =>
  apiJson({ ok: false, error: code, ...(detail ? { detail } : {}) }, status);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalJson((value as Record<string, unknown>)[k])).join(",") + "}";
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export function validateConfigGuardrails(config: unknown): string | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) return "INVALID_CONFIG_OBJECT";
  const c = config as Record<string, unknown>;
  const membership = c.membership as Record<string, unknown> | undefined;
  const recharge = c.recharge as Record<string, unknown> | undefined;
  const ai = c.ai as Record<string, unknown> | undefined;
  const storage = c.storage as Record<string, unknown> | undefined;
  const retention = c.retention as Record<string, unknown> | undefined;
  const security = c.security as Record<string, unknown> | undefined;
  const privacy = c.privacy as Record<string, unknown> | undefined;
  if (membership && membership.lifetimePublicSaleEnabled === true) {
    return "LIFETIME_PUBLIC_SALE_FORBIDDEN";
  }
  for (const amount of [recharge?.standardBonus888Micros, recharge?.memberBonus888Micros]) {
    if (amount !== undefined && (typeof amount !== "number" || !Number.isSafeInteger(amount)
      || amount < 0 || amount > 1_000_000_000_000_000 || amount % 10_000 !== 0)) return "INVALID_RECHARGE_BONUS";
  }
  if (recharge && typeof recharge.defaultGiftExpiryDays === "number"
    && (!Number.isSafeInteger(recharge.defaultGiftExpiryDays) || recharge.defaultGiftExpiryDays < 1 || recharge.defaultGiftExpiryDays > 3650)) {
    return "INVALID_GIFT_EXPIRY_DAYS";
  }
  if (ai) {
    if (typeof ai.openaiGrantHardCapUsd === "number" && (ai.openaiGrantHardCapUsd > 100 || ai.openaiGrantHardCapUsd <= 0)) {
      return "OPENAI_HARD_CAP_EXCEEDED";
    }
    if (ai.allowCashBackfillForOpenAiGrant === true) {
      return "CASH_BACKFILL_FORBIDDEN";
    }
    if (typeof ai.billingMultiplier === "number" && (ai.billingMultiplier <= 0 || ai.billingMultiplier > 10)) {
      return "INVALID_AI_MULTIPLIER";
    }
    if (typeof ai.memberDiscountMultiplier === "number" && (ai.memberDiscountMultiplier <= 0 || ai.memberDiscountMultiplier > 1)) {
      return "INVALID_MEMBER_DISCOUNT_MULTIPLIER";
    }
  }
  if (storage) {
    if (typeof storage.protectionDays === "number" && storage.protectionDays < 30) {
      return "PROTECTION_PERIOD_BELOW_MINIMUM";
    }
    if (typeof storage.expansionStepGb === "number" && storage.expansionStepGb !== 10) {
      return "INVALID_EXPANSION_STEP";
    }
  }
  if (retention) {
    if (typeof retention.freeDays === "number" && retention.freeDays < 180) return "RETENTION_FREE_BELOW_MINIMUM";
    if (typeof retention.specialtyDays === "number" && retention.specialtyDays < 240) return "RETENTION_SPECIALTY_BELOW_MINIMUM";
    if (typeof retention.fullMonthlyDays === "number" && retention.fullMonthlyDays < 365) return "RETENTION_FULL_BELOW_MINIMUM";
    if (typeof retention.backupGeneralDays === "number" && retention.backupGeneralDays < 30) return "BACKUP_GENERAL_BELOW_MINIMUM";
    if (typeof retention.backupFinanceDays === "number" && retention.backupFinanceDays < 180) return "BACKUP_FINANCE_BELOW_MINIMUM";
  }
  if (security) {
    if (security.allowRootDemotion === true || security.allowRootDeletion === true) {
      return "ROOT_PROTECTION_IMMUTABLE";
    }
    if (typeof security.minPasswordLength === "number" && security.minPasswordLength < 8) {
      return "PASSWORD_MIN_LENGTH_VIOLATION";
    }
  }
  if (privacy) {
    if (privacy.allowPrivateToPublicByConfig === true) return "PRIVACY_EXPOSURE_FORBIDDEN";
    if (privacy.allowE2eeDecryptionByAdmin === true) return "E2EE_DECRYPTION_FORBIDDEN";
  }
  return null;
}

export async function getActiveRechargeBonusRule(db: D1Database, nowMs = Date.now()) {
  const active = await getActiveDsTask74Config(db, nowMs);
  const recharge = active?.config?.recharge as Record<string, unknown> | undefined;
  const standard = recharge?.standardBonus888Micros ?? 112_000_000;
  const member = recharge?.memberBonus888Micros ?? 112_000_000;
  const expiryDays = recharge?.defaultGiftExpiryDays ?? 90;
  if (typeof standard !== "number" || typeof member !== "number" || typeof expiryDays !== "number"
    || validateConfigGuardrails({ recharge })) throw new Error("INVALID_RECHARGE_RULE");
  return { versionNumber: active?.versionNumber ?? 0, standardBonus888Micros: standard,
    memberBonus888Micros: member, defaultGiftExpiryDays: expiryDays };
}

export async function getActiveDsTask74Config(db: D1Database, nowMs = Date.now()) {
  const row = await db.prepare(`
    SELECT version_number AS versionNumber, config_id AS configId, status, scope,
      config_json AS configJson, config_sha256 AS configSha256, effective_at AS effectiveAt,
      source_version AS sourceVersion, applied_at AS appliedAt
    FROM ds_task74_config_versions
    WHERE status='active' AND effective_at <= ?1
    ORDER BY version_number DESC LIMIT 1
  `).bind(nowMs).first<{
    versionNumber: number; configId: string; status: string; scope: string;
    configJson: string; configSha256: string; effectiveAt: number; sourceVersion: number | null; appliedAt: number;
  }>();
  if (!row) return null;
  return {
    versionNumber: row.versionNumber,
    configId: row.configId,
    status: row.status,
    scope: row.scope,
    config: JSON.parse(row.configJson) as Record<string, unknown>,
    configSha256: row.configSha256,
    effectiveAt: row.effectiveAt,
    sourceVersion: row.sourceVersion,
    appliedAt: row.appliedAt,
  };
}

export async function handleTask74Config(db: D1Database, payload: ConfigControlInput): Promise<Response> {
  const action = String(payload.action || "");
  const actorSubject = String(payload.actorSubject || "system").slice(0, 128);
  const requestId = String(payload.requestId || "").slice(0, 120);

  if (action === "status") {
    const active = await getActiveDsTask74Config(db);
    const maxVersion = await db.prepare("SELECT coalesce(max(version_number),0) AS v FROM ds_task74_config_versions")
      .first<number>("v") ?? 0;
    const scheduled = await db.prepare(`
      SELECT version_number AS versionNumber, config_id AS configId, config_sha256 AS configSha256,
        effective_at AS effectiveAt
      FROM ds_task74_config_versions WHERE status='scheduled' ORDER BY version_number DESC LIMIT 5
    `).all<Record<string, unknown>>();
    return apiJson({ ok: true, active, maxVersion, scheduled: scheduled.results, connected: true, editable: true,
      rechargeBonusRule: await getActiveRechargeBonusRule(db) });
  }

  if (action === "validate") {
    const config = payload.config;
    const violation = validateConfigGuardrails(config);
    if (violation) return err(violation, 400);
    const sha = await sha256Hex(canonicalJson(config));
    return apiJson({ ok: true, valid: true, configSha256: sha, connected: true, editable: true });
  }

  if (action === "publish" || action === "rollback") {
    const versionNumber = Number(payload.versionNumber);
    const configId = String(payload.configId || "");
    const scope = String(payload.scope || "both");
    const config = payload.config;
    const providedSha = String(payload.configSha256 || "");
    const effectiveAt = Number(payload.effectiveAt || Date.now());
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    const sourceVersion = payload.sourceVersion === undefined || payload.sourceVersion === null
      ? null : Number(payload.sourceVersion);

    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1
      || !configId || configId.length > 128
      || (scope !== "ds" && scope !== "both")
      || !Number.isSafeInteger(effectiveAt) || effectiveAt <= 0
      || reason.length < 3 || reason.length > 500) {
      return err("INVALID_REQUEST", 400);
    }

    const violation = validateConfigGuardrails(config);
    if (violation) return err(violation, 400);

    const canonical = canonicalJson(config);
    const computedSha = await sha256Hex(canonical);
    if (providedSha !== computedSha) return err("CONFIG_HASH_MISMATCH", 400);

    const maxRow = await db.prepare("SELECT coalesce(max(version_number),0) AS v FROM ds_task74_config_versions")
      .first<number>("v") ?? 0;
    if (versionNumber <= maxRow) return err("VERSION_CONFLICT", 409);

    const nowMs = Date.now();
    const isScheduled = effectiveAt > nowMs + 5_000;
    const status = isScheduled ? "scheduled" : "active";

    try {
      const statements: D1PreparedStatement[] = [];
      if (!isScheduled) {
        statements.push(db.prepare(`
          UPDATE ds_task74_config_versions SET status='superseded'
          WHERE status IN ('active','scheduled')
        `));
      }
      statements.push(db.prepare(`
        INSERT INTO ds_task74_config_versions(
          version_number, config_id, status, scope, config_json, config_sha256,
          effective_at, source_version, published_by_subject, reason, applied_at
        ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
      `).bind(versionNumber, configId, status, scope, canonical, computedSha,
        effectiveAt, sourceVersion, actorSubject, reason, nowMs));
      statements.push(db.prepare(`
        INSERT INTO ds_task74_admin_audit(
          id, purpose, action, aeris_actor_subject, target_type, target_id,
          success, meta_json, request_id, created_at
        ) VALUES(?1,'aeris-admin-config-v1',?2,?3,'config_version',?4,1,?5,?6,?7)
      `).bind(crypto.randomUUID(), action === "rollback" ? "config.rollback" : "config.publish",
        actorSubject, configId, JSON.stringify({ versionNumber, status, configSha256: computedSha, effectiveAt, sourceVersion }),
        requestId, nowMs));
      await db.batch(statements);
    } catch (error) {
      if (String(error).includes("DS_TASK74_VERSION_DOWNGRADE") || String(error).includes("UNIQUE constraint")) {
        return err("VERSION_CONFLICT", 409);
      }
      throw error;
    }

    return apiJson({
      ok: true, versionNumber, configId, status, configSha256: computedSha,
      effectiveAt, appliedAt: nowMs,
    });
  }

  if (action === "apply_scheduled") {
    const nowMs = Date.now();
    const due = await db.prepare(`
      SELECT version_number AS versionNumber, config_id AS configId, config_sha256 AS configSha256
      FROM ds_task74_config_versions
      WHERE status='scheduled' AND effective_at <= ?1
      ORDER BY version_number DESC LIMIT 1
    `).bind(nowMs).first<{ versionNumber: number; configId: string; configSha256: string }>();
    if (due && (payload.versionNumber !== due.versionNumber || payload.configSha256 !== due.configSha256)) {
      return err("VERSION_CONFLICT", 409);
    }
    if (!due) return apiJson({ ok: true, applied: false, active: await getActiveDsTask74Config(db, nowMs) });
    await db.batch([
      db.prepare("UPDATE ds_task74_config_versions SET status='superseded' WHERE status IN ('active','scheduled') AND version_number < ?1")
        .bind(due.versionNumber),
      db.prepare("UPDATE ds_task74_config_versions SET status='active' WHERE version_number = ?1")
        .bind(due.versionNumber),
    ]);
    return apiJson({ ok: true, applied: true, active: await getActiveDsTask74Config(db, nowMs) });
  }

  return err("INVALID_ACTION", 400);
}
