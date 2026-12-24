import { activeDsActor } from "../auth/store";
import type { WalletBalanceSources, WalletEntry, WalletFilter, WalletPage, WalletSummary } from "../contracts/ds-wallet";
import { GenerationError } from "../ds-chat/providers";
import { staffGeneration } from "../ds-chat/quota";
import { requireHistoryActor, type HistoryEnvironment } from "../ds-history/auth";
import { apiJson, bodyIsEmpty, methodNotAllowed } from "../http";
import { walletReadAllowed } from "./eligibility";

const pageSize = 20;
const filters = new Set<string>(["all", "funding", "usage", "refund", "reversal", "adjustment", "hold"]);
type Cursor = Pick<WalletEntry, "createdAt" | "kind" | "id">;
type WalletActor = { userId: string; tokenDigest: string };

function decodeCursor(value: string): Cursor {
  try {
    if (value.length > 4096) throw new Error();
    const fields: unknown = JSON.parse(decodeURIComponent(atob(value)));
    if (!Array.isArray(fields) || fields.length !== 3) throw new Error();
    const [createdAt, kind, id] = fields;
    if (!Number.isSafeInteger(createdAt) || createdAt < 0 || typeof id !== "string" || !id
      || !(kind === "order" || filters.has(kind) && kind !== "all")) throw new Error();
    return { createdAt, kind, id };
  } catch {
    throw new GenerationError("INVALID_REQUEST", 400);
  }
}

export function encodeCursor({ createdAt, kind, id }: Cursor) {
  return btoa(encodeURIComponent(JSON.stringify([createdAt, kind, id])));
}

export async function readWalletPage(db: D1Database, actor: WalletActor, filter: WalletFilter, after: Cursor | null): Promise<WalletPage> {
  const summary = db.prepare(`SELECT CAST(balance_micros AS TEXT) AS balanceMicros,
    CAST(available_micros AS TEXT) AS availableMicros, CAST(reserved_micros AS TEXT) AS reservedMicros,
    CAST(frozen_micros AS TEXT) AS frozenMicros, CAST(funding_micros AS TEXT) AS fundingMicros,
    CAST(usage_micros AS TEXT) AS usageMicros, ${staffGeneration} AS staff,
    CAST(paid_micros AS TEXT) AS paidMicros, CAST(gift_micros AS TEXT) AS giftMicros,
    CAST(paid_reserved_micros AS TEXT) AS paidReservedMicros, CAST(gift_reserved_micros AS TEXT) AS giftReservedMicros,
    CAST(paid_available_micros AS TEXT) AS paidAvailableMicros, CAST(gift_available_micros AS TEXT) AS giftAvailableMicros
    FROM ds_wallet_split_balances WHERE owner_id=?3 AND ${activeDsActor}
    AND ${walletReadAllowed}`)
    .bind(actor.tokenDigest, Math.floor(Date.now() / 1000), actor.userId);
  const history = walletHistory(db, actor.userId, filter, after);
  type BalanceRow = WalletSummary & WalletBalanceSources & { staff: 0 | 1 };
  const [balance, historyPage, gifts] = await db.batch<BalanceRow | WalletEntry>([summary, history, giftBatches(db, actor.userId, 0)]);
  const row = balance.results[0] as BalanceRow | undefined;
  if (!row) throw new GenerationError("WALLET_ACCESS_UNAVAILABLE", 403);
  const { staff, paidMicros, giftMicros, paidReservedMicros, giftReservedMicros, paidAvailableMicros, giftAvailableMicros, ...amounts } = row;
  const items = historyPage.results as WalletEntry[];
  const records = items.slice(0, pageSize);
  return { giftLots: gifts.results.slice(0, pageSize) as unknown as WalletPage["giftLots"], moreGiftLots: gifts.results.length > pageSize,
    currency: "CNY", entitlement: staff === 1 ? "unlimited" : "wallet", summary: amounts,
    sources: { paidMicros, giftMicros, paidReservedMicros, giftReservedMicros, paidAvailableMicros, giftAvailableMicros }, records,
    nextCursor: items.length > pageSize ? encodeCursor(records[pageSize - 1]) : null };
}

export async function walletRoute(request: Request, env: HistoryEnvironment) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  try {
    const query = new URL(request.url).searchParams;
    const filter = query.get("filter") ?? "all";
    if (!filters.has(filter) || [...query.keys()].some(key => key !== "filter" && key !== "cursor")
      || query.getAll("cursor").length > 1 || query.getAll("filter").length > 1 || !await bodyIsEmpty(request)) {
      return apiJson({ error: "INVALID_REQUEST" }, 400);
    }
    const cursor = query.get("cursor");
    const after = cursor === null ? null : decodeCursor(cursor);
    const { db, actor } = await requireHistoryActor(request, env);
    return apiJson(await readWalletPage(db, actor, filter as WalletFilter, after));
  } catch (error) {
    if (error instanceof GenerationError) return apiJson({ error: error.code }, error.status);
    return apiJson({ error: "WALLET_UNAVAILABLE" }, 503);
  }
}

function walletHistory(db: D1Database, ownerId: string, filter: string, after: Cursor | null) {
  // Pending orders and active holds carry no balance movement. Confirmed orders appear once, through their posting.
  return db.prepare(`WITH members AS (SELECT user_id FROM ds_wallet_owners WHERE owner_id=?1),
    entries(id,kind,state,createdAt,amountMicros,direction,orderId,channel,usageEventId,originalPostingId,product,business) AS (
      SELECT p.id,p.kind,'posted',
        CASE WHEN p.kind='funding' AND p.created_at<100000000000 THEN p.created_at*1000 ELSE p.created_at END,
        CAST(p.amount_micros AS TEXT),CASE WHEN p.credit_account='prepaid_liability' THEN 'credit' ELSE 'debit' END,
        r.order_id,r.provider,h.usage_event_id,p.source_posting_id,'ds',NULL
      FROM ds_wallet_postings p LEFT JOIN ds_wallet_funding_receipts r ON r.id=p.funding_receipt_id
        LEFT JOIN ds_wallet_holds h ON h.id=p.hold_id WHERE p.user_id IN members
        AND (?2='all' OR p.kind=?2)
      UNION ALL SELECT p.id,p.kind,'posted',p.created_at,CAST(p.amount_micros AS TEXT),
        CASE WHEN p.credit_account='prepaid_liability' THEN 'credit' ELSE 'debit' END,
        p.order_id,NULL,p.operation_id,NULL,'aeris',p.business FROM ds_wallet_shared_postings p
        WHERE p.user_id IN members AND (?2='all' OR p.kind=?2 OR (?2='refund' AND p.debit_account='membership_proration'))
      UNION ALL SELECT 'aeris:'||s.id,'hold',CASE s.state WHEN 'reserved' THEN 'held' ELSE 'dispatched' END,
        s.created_at,CAST(s.maximum AS TEXT),'none',s.order_id,NULL,s.id,NULL,'aeris',s.business FROM ds_wallet_current s
        WHERE s.user_id IN members AND s.state IN ('reserved','dispatched') AND ?2 IN ('all','hold')
      UNION ALL SELECT o.id,'order',o.state,o.created_at,CAST(o.amount_micros AS TEXT),'none',o.id,o.provider,NULL,NULL,'ds',NULL
        FROM ds_wallet_order_history o WHERE o.user_id IN members AND o.state IN ('pending_review','rejected')
        AND NOT EXISTS (SELECT 1 FROM ds_wallet_orders r WHERE r.id=o.id AND substr(r.operation_key,1,9)='recharge:')
        AND ?2 IN ('all','funding')
      UNION ALL SELECT h.id,'hold',h.state,h.created_at,CAST(h.maximum_micros AS TEXT),'none',NULL,NULL,h.usage_event_id,NULL,'ds',NULL
        FROM ds_wallet_effective_holds h WHERE h.user_id IN members
        AND ?2 IN ('all','hold')
    ) SELECT * FROM entries WHERE (?3 IS NULL OR (createdAt,kind,id)<(?3,?4,?5))
    ORDER BY createdAt DESC,kind DESC,id DESC LIMIT ?6`)
    .bind(ownerId, filter, after?.createdAt ?? null, after?.kind ?? null, after?.id ?? null, pageSize + 1);
}

export function statementHistory(db: D1Database, ownerId: string, filter: string, cursor: string) {
  if (!filters.has(filter)) throw new GenerationError("INVALID_REQUEST", 400);
  return walletHistory(db, ownerId, filter, cursor ? decodeCursor(cursor) : null);
}

export function giftBatches(db: D1Database, ownerId: string, after: number) {
  return db.prepare(`SELECT expires_at expiresAt,sum(remaining) remainingMicros,sum(locked) lockedMicros
    FROM ds_wallet_lot_funds WHERE owner_id=?1 AND remaining>0 AND expires_at>?2
    AND expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER)
    GROUP BY expires_at ORDER BY expires_at LIMIT 21`).bind(ownerId, after);
}
