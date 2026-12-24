// Synthetic known-answer rehearsal; never accepts a database path or cloud binding.
const run = (db, q, ...args) => db.prepare(q).run(...args);
function makeHold(db, h, call, sale) {
  run(
    db,
    `INSERT INTO ds_wallet_holds(id,user_id,activity,usage_event_id,operation_key,quote_digest,quote_json,maximum_micros,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    h.id,
    h.user_id,
    h.activity,
    h.usage_event_id,
    h.operation_key,
    h.quote_digest,
    h.quote_json,
    h.maximum_micros,
    h.created_at,
    h.expires_at,
  );
  run(
    db,
    `INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,started_at,status,evidence_state,reservation_id) VALUES(?,?,?,?,?,?,?,?,'dispatched','pending',?)`,
    call.id,
    call.account_id,
    call.request_id,
    call.source_id,
    call.provider,
    call.activity,
    call.funding,
    call.started_at,
    call.reservation_id,
  );
  run(
    db,
    `INSERT INTO ds_call_sales(call_id,quoted_at,valid_until,lines_json,maximum_json,state) VALUES(?,?,?,?,?,'pending')`,
    sale.call_id,
    sale.quoted_at,
    sale.valid_until,
    sale.lines_json,
    sale.maximum_json,
  );
  run(db, "UPDATE ds_wallet_holds SET state='dispatched',dispatched_at=? WHERE id=?", h.dispatched_at, h.id);
  run(db, "UPDATE ds_wallet_holds SET state='unknown' WHERE id=?", h.id);
}

export function populate(a, through, now = Date.now()) {
  run(a, "INSERT INTO users(id,status) VALUES('only-synthetic','active'),('only-staff','active')");
  run(a, "INSERT INTO aeris_identities VALUES('http://127.0.0.1:8381','fixture-subject','only-synthetic')");
  for (const [id, amount, gift] of [
    ["paid", 1250000, 0],
    ["gift", 500000, 500000],
  ]) {
    run(
      a,
      "INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros) VALUES(?,'only-synthetic','adjustment','wallet_adjustments','prepaid_liability',?,?,?, ?,?,'only-staff','fixture',?)",
      id,
      amount,
      (id === "paid" ? "a" : "c").repeat(64),
      now,
      id,
      id,
      gift,
    );
  }
  run(
    a,
    "INSERT INTO ds_wallet_spending_consent(user_id,revision,budget_micros,enabled,automatic,changed_at) VALUES('only-synthetic',1,1000000,1,1,?)",
    now,
  );
  run(
    a,
    `INSERT INTO ds_history_index_documents(id,user_id,kind,source_rowid,source_id,source_time,fragment_offset,search_scope,normalized_fragment,short_terms)
 VALUES(41,'only-synthetic','message',41,'fixture-message','2026-12-19',0,'fixture','synthetic lantern','ax')`,
  );
  for (const [id, n] of [
    ["hold-a", 150000],
    ["hold-b", 100000],
    ["hold-c", 80380],
  ]) {
    const sale = {
      accountId: "only-synthetic",
      quotedAt: now,
      validUntil: now + 60000,
      lines: [{ synthetic: true }],
      maximum: { micros: n },
    };
    const quote = {
      maximum: sale.maximum,
      supplierCall: {
        sale,
        authorizationId: "proof" + id,
        requestId: "req" + id,
        sourceId: "src" + id,
        provider: "deepseek",
        activity: "synthetic",
        consent: { giftEligible: true, automatic: false, revision: 1 },
      },
    };
    makeHold(
      a,
      {
        id,
        user_id: "only-synthetic",
        activity: "supplier_call",
        usage_event_id: "call" + id,
        operation_key: "op" + id,
        quote_digest: "b".repeat(64),
        quote_json: JSON.stringify(quote),
        maximum_micros: n,
        created_at: now,
        expires_at: now + 60000,
        dispatched_at: now,
      },
      {
        id: "call" + id,
        account_id: "only-synthetic",
        request_id: "req" + id,
        source_id: "src" + id,
        provider: "deepseek",
        activity: "synthetic",
        funding: "account_funded",
        started_at: now,
        reservation_id: id,
      },
      {
        call_id: "call" + id,
        quoted_at: now,
        valid_until: now + 60000,
        lines_json: JSON.stringify(sale.lines),
        maximum_json: JSON.stringify(sale.maximum),
      },
    );
  }

  run(a, "INSERT INTO users(id,status) VALUES('second','active')");
  run(a, "INSERT INTO aeris_identities VALUES('http://127.0.0.1:8381','second-subject','second')");
  run(
    a,
    "INSERT INTO ds_wallet_orders(id,user_id,provider,amount_micros,operation_key,created_at,gift_bonus_micros) VALUES('terms','only-synthetic','alipay',888000000,'recharge-b:terms',?,?)",
    now,
    through >= 93 ? 112000000 : 122000000,
  );
  run(
    a,
    "INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros) VALUES('second-paid','second','adjustment','wallet_adjustments','prepaid_liability',650000,?,?,'second-paid','second-paid','only-staff','fixture',0)",
    "d".repeat(64),
    now,
  );
  if (through >= 93)
    run(
      a,
      "INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,evidence_digest,created_at,operation_key,business_ref,actor_id,reason,gift_micros) VALUES('expired','second','adjustment','wallet_adjustments','prepaid_liability',10000,?,?,'expired','expired','only-staff','fixture',10000)",
      "e".repeat(64),
      now - 91 * 86400000,
    );
}
