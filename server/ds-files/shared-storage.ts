import { providerConfig, type AuthEnvironment } from "../auth/native-aeris";
import { base64Url, createToken, unixTime } from "../auth/tokens";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";

export type StorageEnvironment = Partial<AuthEnvironment> & {
  DS_SHARED_STORAGE_SECRET?: string;
  DS_TASK72_STORAGE?: string;
  DS_SHARED_WALLET_SECRET?: string;
  DS_ACCOUNT_ERASURE_SECRET?: string;
};
type Domain = "library" | "original" | "legacy";
type Operation = { subject: string; operationId: string; domain: Domain; bytes: number; state: "pending" | "held" | "stored" | "released" };
type Summary = { version: "storage.v1"; capacityBytes: number | null; usedBytes: number; reservedBytes: number; overBytes: number; metered?: boolean; protectionDeadline?: number | null };
const unavailable = () => new GenerationError("LIBRARY_UNAVAILABLE", 503);
const fields = "operation_id AS operationId,subject,domain,bytes,state";
const encoder = new TextEncoder();

export async function sharedStorage(db: D1Database) {
  if (!await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_storage_control'").first()) return false;
  return await db.prepare("SELECT enabled FROM ds_storage_control WHERE id=1").first("enabled") === 1;
}

type StaffChange = { subject: string; revision: number; active: number };

async function call(env: StorageEnvironment, subject: string, op?: Operation, staff?: StaffChange) {
  const secret = env.DS_SHARED_STORAGE_SECRET;
  const config = env.DS_AUTH_ORIGIN && providerConfig(env as AuthEnvironment, new URL(env.DS_AUTH_ORIGIN));
  if (!config || !secret || !/^[A-Za-z0-9_-]{43}$/u.test(secret)
    || [config.clientSecret, env.DS_SHARED_WALLET_SECRET, env.DS_ACCOUNT_ERASURE_SECRET].includes(secret)
    || config.issuer !== config.endpoint) throw unavailable();
  const timestamp = String(unixTime());
  const nonce = createToken();
  const action = staff ? "staff" : !op ? "summary" : op.state === "stored" ? "commit" : op.state === "released" ? "release" : "reserve";
  const body = JSON.stringify({ version: "storage.v1", action, subject, revision: staff?.revision, active: staff?.active, operationId: op?.operationId, domain: op?.domain, bytes: op?.bytes });
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const proof = await crypto.subtle.sign("HMAC", key, encoder.encode([
    "ds-native-v1", config.issuer, config.origin, config.clientId, timestamp, nonce, body,
  ].join("\n")));
  const response = await fetch(config.endpoint + "/api/internal/ds-storage/v1", {
    method: "POST", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/json", "X-DS-Client": config.clientId, "X-DS-Time": timestamp,
      "X-DS-Nonce": nonce, "X-DS-Proof": base64Url(new Uint8Array(proof)) }, body,
  }).catch(() => { throw unavailable(); });
  // Workerd rejects redirect: "error" before sending. Never follow or parse a redirected response.
  if (response.redirected || (response.status >= 300 && response.status < 400)) throw unavailable();
  const result = await response.json<Summary & { revision?: number; operationId?: string; state?: string; error?: string }>().catch(() => null);
  if (action === "reserve" && response.status === 413 && result?.error === "CAPACITY") {
    throw new GenerationError("LIBRARY_CAPACITY", 413);
  }
  if (!response.ok || result?.version !== "storage.v1") throw unavailable();
  if (op && (result.operationId !== op.operationId || result.state !== (action === "reserve" ? "held" : op.state))) throw unavailable();
  if (staff && result.revision !== staff.revision) throw unavailable();
  if (!op && !staff && ![result.usedBytes, result.reservedBytes, result.overBytes, ...(result.capacityBytes === null ? [] : [result.capacityBytes])]
    .every(n => Number.isSafeInteger(n) && n >= 0)) throw unavailable();
  return result;
}

async function syncStaff(db: D1Database, env: StorageEnvironment, subject?: string) {
  const { results } = await db.prepare("SELECT subject,revision,active FROM ds_storage_staff WHERE synced=0 AND (?1 IS NULL OR subject=?1) LIMIT 10")
    .bind(subject ?? null).all<StaffChange>();
  for (const row of results) {
    await call(env, row.subject, undefined, row);
    await db.prepare("UPDATE ds_storage_staff SET synced=1 WHERE subject=? AND revision=?").bind(row.subject,row.revision).run();
  }
}

export async function sharedUsage(db: D1Database, env: StorageEnvironment, actor: EligibilityActor) {
  if (actor.issuer !== env.AERIS_ISSUER) throw unavailable();
  await syncStaff(db, env, actor.subject);
  const { usedBytes, capacityBytes, reservedBytes, overBytes, protectionDeadline, metered } = await call(env, actor.subject);
  const summary = { usedBytes, capacityBytes, reservedBytes, overBytes };
  if (env.DS_TASK72_STORAGE !== "1") return summary;
  if (metered !== undefined && typeof metered !== "boolean") throw unavailable();
  if (overBytes !== Math.max(0, usedBytes - (capacityBytes ?? usedBytes))) throw unavailable();
  if (overBytes && (!protectionDeadline || !Number.isSafeInteger(protectionDeadline)
    || protectionDeadline < 0 || protectionDeadline > 8640000000000000)) throw unavailable();
  // call() already validated the registered issuer. Never follow a URL from the response.
  return { ...summary, metered: metered === true, protectionDeadline: overBytes ? protectionDeadline : undefined,
    storageManagementUrl: new URL("/transfer", actor.issuer).href };
}

// Preserve owner download and delete during overage. Provider dispatch and
// mutations require a fresh signed Aeris summary, including cached renditions.
export async function requireStorageWrite(db: D1Database, env: StorageEnvironment, actor: EligibilityActor) {
  if (env.DS_TASK72_STORAGE !== "1") return;
  if (!await sharedStorage(db)) throw unavailable();
  if ((await sharedUsage(db, env, actor)).overBytes > 0) throw new GenerationError("LIBRARY_UNAVAILABLE", 403);
}

export async function authorizeStorage(db: D1Database, env: StorageEnvironment, actor: EligibilityActor, domain: Domain, id: string) {
  const op = await db.prepare(`SELECT ${fields} FROM ds_storage_operations
    WHERE user_id=? AND domain=? AND item_id=? AND state!='released'`).bind(actor.userId, domain, id).first<Operation>();
  if (!op || actor.issuer !== env.AERIS_ISSUER || actor.subject !== op.subject) throw unavailable();
  await requireStorageWrite(db, env, actor);
  if (op.state !== "pending") return;
  await syncStaff(db, env, actor.subject);
  await call(env, actor.subject, op);
  const held = await db.prepare(`UPDATE ds_storage_operations SET state='held',synced=1
    WHERE operation_id=? AND state IN ('pending','held') RETURNING operation_id`).bind(op.operationId).first();
  if (!held) throw unavailable();
}

// File state and the outbox change together in D1. Unknown delivery keeps capacity occupied.
export async function flushStorage(db: D1Database, env: StorageEnvironment, userId?: string) {
  if (!await sharedStorage(db)) return;
  if (!userId) await syncStaff(db, env);
  const queue = await db.prepare(`SELECT ${fields} FROM ds_storage_operations
    WHERE synced=0 AND state IN ('stored','released') AND retry_at<=unixepoch() AND (?1 IS NULL OR user_id=?1)
    ORDER BY retry_at LIMIT 12`).bind(userId ?? null).all<Operation>();
  for (const op of queue.results) {
    try {
      await call(env, op.subject, op);
      if (op.state === "released") {
        await db.prepare("DELETE FROM ds_storage_operations WHERE operation_id=? AND state='released'").bind(op.operationId).run();
      } else {
        await db.prepare("UPDATE ds_storage_operations SET synced=1 WHERE operation_id=? AND state='stored'").bind(op.operationId).run();
      }
    } catch {
      await db.prepare("UPDATE ds_storage_operations SET retry_at=unixepoch()+60 WHERE operation_id=? AND state=?")
        .bind(op.operationId, op.state).run();
    }
  }
}
