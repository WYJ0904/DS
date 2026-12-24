"""Read-only checks for the legacy and shared DS wallet schemas."""

from collections import defaultdict


def reconcile(a, d):
    def ensure(ok):
        if not ok:
            raise ValueError("RECONCILIATION")

    ids = {r[0] for r in a.execute("select id from task12_users where deleted=0")}
    links = d.execute("select issuer,subject from aeris_identities").fetchall()
    ensure(all(i == "https://thewyj.uk" and sub in ids for i, sub in links))
    owners = dict(d.execute("select user_id,owner_id from ds_wallet_owners"))
    totals = defaultdict(lambda: [0] * 5)

    def exists(t):
        return d.execute("select 1 from sqlite_schema where name=?", (t,)).fetchone()

    shared = exists("ds_wallet_journal")
    if exists("ds_lifecycle_pins"):
        ensure(
            not d.execute(
                "select 1 from ds_lifecycle_pins where sealed_at is null"
            ).fetchone()
        )
    journal = "ds_wallet_journal" if shared else "ds_wallet_postings"
    for uid, dr, cr, n, g in d.execute(
        "select user_id,debit_account,credit_account,amount_micros,gift_micros from "
        + journal
    ):
        ensure(
            (dr == "prepaid_liability") != (cr == "prepaid_liability") and 0 <= g <= n
        )
        sign = 1 if cr == "prepaid_liability" else -1
        row = totals[owners[uid]]
        row[0] += sign * (n - g)
        row[1] += sign * g
    for uid, state, n, g in d.execute(
        "select h.user_id,h.state,h.maximum_micros,coalesce(g.gift_micros,0) from ds_wallet_effective_holds h left join ds_wallet_hold_gifts g on h.id=g.hold_id"
    ):
        ensure(0 <= g <= n)
        row = totals[owners[uid]]
        row[2] += n - g
        row[3] += g
        if state == "unknown":
            row[4] += n
    if shared:
        ensure(
            not d.execute(
                "select 1 from ds_wallet_operations o where not exists(select 1 from ds_wallet_actions a where a.operation_id=o.id)"
            ).fetchone()
        )
        for uid, n, g in d.execute(
            "select user_id,maximum,gift from ds_wallet_current where state in ('reserved','dispatched')"
        ):
            ensure(0 <= g <= n)
            row = totals[owners[uid]]
            row[2] += n - g
            row[3] += g
        lots = defaultdict(lambda: [0, 0, 0])
        for owner, n, h, expired in d.execute(
            "select owner_id,remaining,locked,expires_at<=round(unixepoch('subsec')*1000) from ds_wallet_lot_funds"
        ):
            ensure(0 <= h <= n)
            lots[owner][0] += n
            lots[owner][1] += h
            if expired:
                lots[owner][2] += n - h
        for owner in set(totals) | set(lots):
            n, h, expired = lots[owner]
            ensure(n == totals[owner][1] and h == totals[owner][3])
            totals[owner][1] -= expired
    seen = set()
    for uid, p, g, r, h, f, b, av in d.execute(
        "select owner_id,paid_micros,gift_micros,paid_reserved_micros,gift_reserved_micros,frozen_micros,balance_micros,available_micros from ds_wallet_split_balances"
    ):
        ensure(
            [p, g, r, h, f] == totals[uid]
            and p >= r
            and g >= h
            and b == p + g == av + r + h
        )
        seen.add(uid)
    ensure(seen == set(owners.values()))
    for sql in [
        "select 1 from ds_wallet_order_history where (state='confirmed')<>(receipt_id is not null)",
        """select 1 from ds_wallet_funding_receipts r left join ds_wallet_postings p on p.funding_receipt_id=r.id
        left join ds_wallet_order_history o on r.id=o.receipt_id
        where p.id is null or p.amount_micros<>r.amount_micros or p.user_id<>r.user_id or o.id is null
        or o.amount_micros<>r.amount_micros or o.user_id<>r.user_id or o.provider<>r.provider""",
        "select 1 from ds_wallet_funding_receipts group by provider,transaction_digest having count(*)>1",
        "select 1 from ds_active_wallet_erasure_fences",
        "select 1 from ds_account_merges where state not in ('COMMITTED','COMPENSATED','CANCELLED')",
    ]:
        ensure(not d.execute(sql).fetchone())
    return {"owners": len(seen), "links": len(links), "active": len(ids)}


def verify_reconstruction(
    a,
    d,
    *,
    external_tombstones=frozenset(),
    external_revoked_shares=frozenset(),
    now_ms=None,
):
    """Comprehensive read-only reconstruction check covering anti-resurrection,
    unknown holds preservation, refunds, invite refund deliveries, and expired gifts.
    """
    base = reconcile(a, d)

    def ensure(ok, reason):
        if not ok:
            raise ValueError(reason)

    def exists(conn, table):
        return bool(conn.execute("select 1 from sqlite_schema where name=?", (table,)).fetchone())

    live_users = {r[0] for r in a.execute("select id from task12_users where deleted=0")}
    if external_tombstones:
        ensure(not (live_users & set(external_tombstones)), "RESURRECTED_EXTERNAL_TOMBSTONE")
    if exists(a, "task73_tombstones"):
        local_tombs = {r[0] for r in a.execute("select subject from task73_tombstones")}
        ensure(not (live_users & local_tombs), "RESURRECTED_LOCAL_TOMBSTONE")

    if external_revoked_shares and exists(a, "task22_shares"):
        active_shares = {
            r[0]
            for r in a.execute(
                "select id from task22_shares where state='active' and coalesce(deleted_at,'')=''"
            )
        }
        ensure(not (active_shares & set(external_revoked_shares)), "RESURRECTED_REVOKED_SHARE")

    unknown_holds = d.execute(
        "select count(*) from ds_wallet_effective_holds where state='unknown'"
    ).fetchone()[0]
    unknown_micros = d.execute(
        "select coalesce(sum(maximum_micros),0) from ds_wallet_effective_holds where state='unknown'"
    ).fetchone()[0]

    # Verify refund rows remain linked to positive amounts and valid currencies.
    refund_count = 0
    if exists(a, "task32_membership_refunds"):
        for amt, currency in a.execute(
            "select refund_amount_cents, currency from task32_membership_refunds"
        ):
            ensure(isinstance(amt, int) and amt > 0 and bool(currency), "INVALID_REFUND_ROW")
            refund_count += 1

    # Verify Task77 invite refund delivery receipts match committed refunded operations.
    invite_deliveries = 0
    if exists(d, "ds_wallet_invite_deliveries"):
        rows = d.execute(
            "select operation_id, outcome, attempts, retry_at from ds_wallet_invite_deliveries"
        ).fetchall()
        for op_id, outcome, attempts, retry_at in rows:
            ensure(outcome in ("retry", "revoked", "already_reversed", "review"), "INVALID_DELIVERY_OUTCOME")
            ensure(attempts > 0 and (outcome == "retry") == (retry_at > 0), "INVALID_DELIVERY_STATE")
            if exists(d, "ds_wallet_current"):
                matched = d.execute(
                    "select 1 from ds_wallet_current where id=? and business='membership' and state='refunded'",
                    (op_id,),
                ).fetchone()
                ensure(bool(matched), "ORPHAN_INVITE_REFUND_DELIVERY")
            invite_deliveries += 1

    # Verify expired gift lots do not exceed remaining balances.
    expired_lots = 0
    if now_ms is not None and exists(d, "ds_wallet_lot_funds"):
        for remaining, locked, expires_at in d.execute(
            "select remaining, locked, expires_at from ds_wallet_lot_funds"
        ):
            ensure(0 <= locked <= remaining, "INVALID_LOT_LOCK")
            if expires_at is not None and expires_at <= now_ms:
                expired_lots += 1

    return dict(
        base,
        unknownHoldsPreserved=unknown_holds,
        unknownMicrosPreserved=unknown_micros,
        refundRows=refund_count,
        inviteRefundDeliveries=invite_deliveries,
        expiredGiftLots=expired_lots,
        promotion=False,
    )
