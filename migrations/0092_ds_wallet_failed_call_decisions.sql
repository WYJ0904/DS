-- An authenticated finance decision closes one failed foreground wallet call.
-- A customer waiver never changes the supplier's evidence or purchase cost.
CREATE TABLE ds_wallet_failed_call_decisions (
  hold_id TEXT PRIMARY KEY REFERENCES ds_wallet_holds(id),
  call_id TEXT NOT NULL UNIQUE REFERENCES ds_supplier_calls(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  operator_id TEXT NOT NULL REFERENCES users(id),
  operation_id TEXT NOT NULL UNIQUE,
  resolution TEXT NOT NULL CHECK(resolution IN ('supplier_no_charge','customer_waiver')),
  case_reference TEXT NOT NULL CHECK(length(case_reference) BETWEEN 1 AND 128),
  supplier_evidence_sha256 TEXT,
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  decided_at INTEGER NOT NULL DEFAULT (CAST(round(unixepoch('subsec')*1000) AS INTEGER)),
  CHECK(owner_id<>operator_id),
  CHECK((resolution='supplier_no_charge')=(supplier_evidence_sha256 IS NOT NULL)),
  CHECK(supplier_evidence_sha256 IS NULL OR
    (length(supplier_evidence_sha256)=64 AND supplier_evidence_sha256 NOT GLOB '*[^0-9a-f]*'))
) STRICT;

CREATE VIEW ds_wallet_failed_call_candidates AS
SELECT h.id AS hold_id,c.id AS call_id,g.id AS request_id,h.user_id AS owner_id,
  c.provider,c.model,h.maximum_micros,c.finished_at AS failed_at,
  CASE WHEN c.provider='google' AND g.attempts=1 AND g.error_code='PROVIDER_MODEL_UNAVAILABLE'
    AND g.upstream_status=404 AND c.supplier_request_id IS NULL AND g.upstream_id IS NULL
    AND g.input_tokens IS NULL AND g.output_tokens IS NULL AND c.raw_usage_json IS NULL
    AND NOT EXISTS (SELECT 1 FROM chat_history_attempts a WHERE a.id=g.id
      AND (a.upstream_accepted_at IS NOT NULL OR a.answer<>''))
    AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls other WHERE other.account_id=c.account_id
      AND other.request_id=g.id AND other.activity='chat' AND other.id<>c.id)
  THEN 1 ELSE 0 END AS can_waive
FROM ds_wallet_bound_calls b JOIN ds_wallet_holds h ON h.id=b.hold_id
JOIN ds_supplier_calls c ON c.id=b.call_id
JOIN ds_generation_events g ON g.id=c.request_id AND g.id=c.source_id AND g.user_id=h.user_id
JOIN ds_call_sales s ON s.call_id=c.id
WHERE h.state='unknown' AND h.dispatched_at IS NOT NULL AND c.activity='chat'
  AND g.purpose='chat' AND g.outcome='failed' AND g.finished_at IS NOT NULL
  AND c.status='failed' AND c.finished_at>=c.started_at AND c.evidence_state='reconciliation_required'
  AND c.cost_amount IS NULL AND c.token_total IS NULL AND c.meters_json IS NULL
  AND s.state='reconciliation_required' AND s.calculated_json IS NULL AND s.measured_lines_json IS NULL
  AND NOT EXISTS (SELECT 1 FROM ds_wallet_postings WHERE hold_id=h.id)
  AND NOT EXISTS (SELECT 1 FROM ds_wallet_call_settlements WHERE call_id=c.id OR hold_id=h.id)
  AND NOT EXISTS (SELECT 1 FROM ds_supplier_call_reviews WHERE call_id=c.id AND amount GLOB '*[1-9]*');

CREATE TRIGGER ds_wallet_failed_call_decision_source BEFORE INSERT ON ds_wallet_failed_call_decisions
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_FAILED_CALL_DECISION_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_failed_call_decisions WHERE hold_id=NEW.hold_id OR call_id=NEW.call_id OR operation_id=NEW.operation_id);
  SELECT RAISE(ABORT,'DS_WALLET_FAILED_CALL_UNVERIFIED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_failed_call_candidates q WHERE q.hold_id=NEW.hold_id AND q.call_id=NEW.call_id
      AND q.owner_id=NEW.owner_id AND (NEW.resolution='supplier_no_charge' OR q.can_waive=1));
END;

CREATE VIEW ds_wallet_customer_waiver_receipts AS
SELECT d.call_id,d.hold_id,d.evidence_digest,
  json_object('basis','customer_waiver','callId',d.call_id,'holdId',d.hold_id,'requestId',c.request_id,
    'accountId',d.owner_id,'provider',c.provider,'caseReference',d.case_reference,
    'actual',json_object('currency',json_object('code','CNY','minorUnitExponent',2),
      'minorUnits',json_object('numerator','0','denominator','1'))) AS evidence_json
FROM ds_wallet_failed_call_decisions d JOIN ds_supplier_calls c ON c.id=d.call_id
WHERE d.resolution='customer_waiver';

-- The original measured receipt remains the only path to a positive wallet
-- posting. A waiver uses an exact, independently guarded zero-value receipt.
DROP TRIGGER ds_wallet_call_receipt_source;
CREATE TRIGGER ds_wallet_call_receipt_source BEFORE INSERT ON ds_wallet_call_settlements
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_CALL_RECEIPT_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_call_settlements WHERE call_id=NEW.call_id OR hold_id=NEW.hold_id OR posting_id=NEW.posting_id
      OR (json_extract(evidence_json,'$.provider')=json_extract(NEW.evidence_json,'$.provider')
      AND json_extract(evidence_json,'$.supplierRequestId')=json_extract(NEW.evidence_json,'$.supplierRequestId')));
  SELECT RAISE(ABORT,'DS_WALLET_CALL_UNVERIFIED') WHERE NEW.posting_id<>'usage:'||NEW.hold_id OR (
    NOT EXISTS (SELECT 1 FROM ds_wallet_calculated_calls WHERE call_id=NEW.call_id AND hold_id=NEW.hold_id AND evidence_json=NEW.evidence_json)
    AND NOT EXISTS (SELECT 1 FROM ds_wallet_customer_waiver_receipts
      WHERE NEW.charged_micros=0 AND call_id=NEW.call_id AND hold_id=NEW.hold_id
        AND evidence_digest=NEW.evidence_digest AND evidence_json=NEW.evidence_json));
END;

CREATE TRIGGER ds_wallet_failed_call_decision_apply AFTER INSERT ON ds_wallet_failed_call_decisions
BEGIN
  INSERT INTO ds_supplier_call_reviews(id,call_id,amount,currency,source_reference,verified_by,verified_at)
    SELECT 'wallet-release:'||NEW.operation_id,c.id,'0',CASE WHEN c.provider='deepseek' THEN 'CNY' ELSE 'USD' END,
      NEW.case_reference,NEW.operator_id,NEW.decided_at/1000
    FROM ds_supplier_calls c WHERE c.id=NEW.call_id AND NEW.resolution='supplier_no_charge'
    ON CONFLICT(call_id,source_reference) DO NOTHING;

  UPDATE ds_wallet_holds SET state='released',release_proof='supplier_no_charge',evidence_digest=NEW.evidence_digest,
    finished_at=max(dispatched_at,NEW.decided_at)
    WHERE id=NEW.hold_id AND NEW.resolution='supplier_no_charge';

  INSERT INTO ds_wallet_call_settlements(call_id,hold_id,posting_id,evidence_json,evidence_digest,charged_micros)
    SELECT call_id,hold_id,'usage:'||hold_id,evidence_json,evidence_digest,0 FROM ds_wallet_customer_waiver_receipts
    WHERE call_id=NEW.call_id AND hold_id=NEW.hold_id;
END;

CREATE TRIGGER ds_wallet_failed_call_decision_no_update BEFORE UPDATE ON ds_wallet_failed_call_decisions
BEGIN SELECT RAISE(ABORT,'DS_WALLET_FAILED_CALL_DECISION_IMMUTABLE'); END;

CREATE TRIGGER ds_wallet_failed_call_decision_no_delete BEFORE DELETE ON ds_wallet_failed_call_decisions
BEGIN SELECT RAISE(ABORT,'DS_WALLET_FAILED_CALL_DECISION_IMMUTABLE'); END;
