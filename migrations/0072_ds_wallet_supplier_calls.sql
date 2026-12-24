-- 0053's activity CHECK is extended in place. The postings' existing foreign keys
-- point back to the same IDs when this D1 migration transaction commits.
PRAGMA defer_foreign_keys=ON;
CREATE TABLE ds_wallet_hold_upgrade AS SELECT * FROM ds_wallet_holds;
DROP TABLE ds_wallet_holds;
CREATE TABLE ds_wallet_holds (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  activity TEXT NOT NULL CHECK(activity IN ('tool','chat','supplier_call')),
  usage_event_id TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  quote_digest TEXT NOT NULL CHECK(length(quote_digest)=64 AND quote_digest NOT GLOB '*[^0-9a-f]*'),
  quote_json TEXT NOT NULL CHECK(json_valid(quote_json)),
  maximum_micros INTEGER NOT NULL CHECK(maximum_micros BETWEEN 1 AND 1000000000000000),
  state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held','dispatched','unknown','released','settled')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  dispatched_at INTEGER CHECK(dispatched_at IS NULL OR dispatched_at>=created_at),
  finished_at INTEGER CHECK(finished_at IS NULL OR finished_at>=created_at),
  evidence_digest TEXT CHECK(evidence_digest IS NULL OR (length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*')),
  release_proof TEXT CHECK(release_proof IN ('not_dispatched','supplier_no_charge')),
  CHECK(state NOT IN ('dispatched','unknown','settled') OR dispatched_at IS NOT NULL),
  CHECK((state IN ('released','settled'))=(finished_at IS NOT NULL)),
  CHECK((state='released')=(release_proof IS NOT NULL)),
  CHECK(state<>'settled' OR evidence_digest IS NOT NULL),
  CHECK(release_proof IS NOT 'supplier_no_charge' OR (dispatched_at IS NOT NULL AND evidence_digest IS NOT NULL)),
  CHECK(release_proof IS NOT 'not_dispatched' OR dispatched_at IS NULL),
  UNIQUE(activity,usage_event_id),
  UNIQUE(user_id,operation_key)
) STRICT;
INSERT INTO ds_wallet_holds SELECT * FROM ds_wallet_hold_upgrade;
DROP TABLE ds_wallet_hold_upgrade;
CREATE INDEX ds_wallet_active_holds ON ds_wallet_holds(user_id) WHERE state IN ('held','dispatched','unknown');
CREATE TRIGGER ds_wallet_hold_requires_balance BEFORE INSERT ON ds_wallet_holds
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_holds WHERE id=NEW.id OR (activity=NEW.activity AND usage_event_id=NEW.usage_event_id)
      OR (user_id=NEW.user_id AND operation_key=NEW.operation_key)
  );
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_INVALID') WHERE NEW.state<>'held'
    OR NEW.dispatched_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.evidence_digest IS NOT NULL;
  SELECT RAISE(ABORT,'DS_WALLET_NONCHARGEABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_nonchargeable_events WHERE user_id=NEW.user_id AND activity=NEW.activity
      AND usage_event_id=NEW.usage_event_id)
    OR (NEW.activity='chat' AND EXISTS (
      SELECT 1 FROM ds_generation_events WHERE id=NEW.usage_event_id AND user_id=NEW.user_id AND outcome<>'started'));
  SELECT RAISE(ABORT,'DS_WALLET_BALANCE_INSUFFICIENT') WHERE NEW.maximum_micros>
    coalesce((SELECT available_micros FROM ds_wallet_balances WHERE owner_id=NEW.user_id),0);
END;

CREATE TRIGGER ds_wallet_hold_transition BEFORE UPDATE ON ds_wallet_holds
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE') WHERE
    NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.activity IS NOT OLD.activity
    OR NEW.usage_event_id IS NOT OLD.usage_event_id OR NEW.operation_key IS NOT OLD.operation_key
    OR NEW.quote_digest IS NOT OLD.quote_digest OR NEW.quote_json IS NOT OLD.quote_json
    OR NEW.maximum_micros IS NOT OLD.maximum_micros OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
    OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at);
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_TRANSITION') WHERE NOT (
    (OLD.state='held' AND NEW.state IN ('dispatched','released'))
    OR (OLD.state='dispatched' AND NEW.state IN ('unknown','released','settled'))
    OR (OLD.state='unknown' AND NEW.state IN ('released','settled'))
  );
  SELECT RAISE(ABORT,'DS_WALLET_HOLD_EXPIRED') WHERE NEW.state='dispatched'
    AND OLD.expires_at<=CAST(round(unixepoch('subsec')*1000) AS INTEGER);
  SELECT RAISE(ABORT,'DS_WALLET_NONCHARGEABLE') WHERE NEW.state IN ('dispatched','settled') AND EXISTS (
    SELECT 1 FROM ds_wallet_nonchargeable_events WHERE user_id=NEW.user_id AND activity=NEW.activity
      AND usage_event_id=NEW.usage_event_id);
  SELECT RAISE(ABORT,'DS_WALLET_SETTLEMENT_PROOF') WHERE NEW.state='settled' AND NOT EXISTS (
    SELECT 1 FROM ds_wallet_postings WHERE hold_id=NEW.id AND kind='usage' AND user_id=NEW.user_id
      AND evidence_digest=NEW.evidence_digest
  );
END;
CREATE TRIGGER ds_wallet_holds_no_delete BEFORE DELETE ON ds_wallet_holds
BEGIN SELECT RAISE(ABORT,'DS_WALLET_HOLD_IMMUTABLE'); END;
CREATE TRIGGER ds_sponsored_wallet_hold_forbidden BEFORE INSERT ON ds_wallet_holds
WHEN (NEW.activity='tool' AND EXISTS(SELECT 1 FROM ds_tool_charge_events t
      WHERE t.id=NEW.usage_event_id AND json_extract(t.quote_json,'$.fundingMode')='platform_sponsored'))
  OR (NEW.activity='chat' AND (EXISTS(SELECT 1 FROM ds_sponsored_generation_holds s WHERE s.request_id=NEW.usage_event_id)
    OR EXISTS(SELECT 1 FROM ds_generation_events g WHERE g.id=NEW.usage_event_id
      AND json_extract(g.thinking_config_json,'$.platformSponsoredTools')=1)))
BEGIN SELECT RAISE(ABORT,'DS_SPONSORED_NO_WALLET'); END;

CREATE UNIQUE INDEX ds_wallet_one_call_authorization ON ds_wallet_holds(json_extract(quote_json,'$.supplierCall.authorizationId'))
  WHERE activity='supplier_call';

CREATE TRIGGER ds_wallet_new_supplier_call BEFORE INSERT ON ds_wallet_holds WHEN NEW.activity='supplier_call'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_NONCHARGEABLE') WHERE substr(NEW.usage_event_id,1,7)='legacy_'
    OR EXISTS(SELECT 1 FROM ds_supplier_calls WHERE id=NEW.usage_event_id)
    OR EXISTS(SELECT 1 FROM ds_wallet_nonchargeable_events WHERE user_id=NEW.user_id
        AND usage_event_id=json_extract(NEW.quote_json,'$.supplierCall.sourceId'))
    OR json_type(NEW.quote_json,'$.supplierCall.authorizationId') IS NOT 'text'
    OR length(trim(json_extract(NEW.quote_json,'$.supplierCall.authorizationId'))) NOT BETWEEN 1 AND 256
    OR EXISTS(SELECT 1 FROM ds_wallet_holds WHERE activity='supplier_call' AND
      json_extract(quote_json,'$.supplierCall.authorizationId')=json_extract(NEW.quote_json,'$.supplierCall.authorizationId'))
    OR json_extract(NEW.quote_json,'$.supplierCall.sale.accountId') IS NOT NEW.user_id
    OR json_extract(NEW.quote_json,'$.supplierCall.sale.maximum') IS NOT json_extract(NEW.quote_json,'$.maximum')
    OR json_type(NEW.quote_json,'$.supplierCall.sale.lines') IS NOT 'array'
    OR json_array_length(NEW.quote_json,'$.supplierCall.sale.lines')=0
    OR json_extract(NEW.quote_json,'$.supplierCall.sale.validUntil') IS NULL
    OR NEW.expires_at>json_extract(NEW.quote_json,'$.supplierCall.sale.validUntil');
END;

-- The Task 25 reservation and settlement IDs may also denote platform or supplier
-- budgets. Accept only a prospective wallet hold and its exact Task 26 price lock.
CREATE VIEW ds_wallet_bound_calls AS
SELECT h.id AS hold_id,c.id AS call_id,c.account_id,c.status,c.evidence_state,s.state AS sale_state
FROM ds_wallet_holds h JOIN ds_supplier_calls c ON h.activity='supplier_call' AND c.id=h.usage_event_id
    AND c.account_id=h.user_id AND c.reservation_id=h.id AND c.funding='account_funded'
  JOIN ds_call_sales s ON s.call_id=c.id
WHERE c.source_id=json_extract(h.quote_json,'$.supplierCall.sourceId')
  AND c.request_id=json_extract(h.quote_json,'$.supplierCall.requestId')
  AND c.provider=json_extract(h.quote_json,'$.supplierCall.provider')
  AND c.activity=json_extract(h.quote_json,'$.supplierCall.activity')
  AND c.model IS json_extract(h.quote_json,'$.supplierCall.model')
  AND c.started_at>=h.created_at AND c.started_at<h.expires_at AND c.started_at>=s.quoted_at
  AND s.quoted_at=json_extract(h.quote_json,'$.supplierCall.sale.quotedAt')
  AND s.valid_until=json_extract(h.quote_json,'$.supplierCall.sale.validUntil')
  AND s.lines_json=json_extract(h.quote_json,'$.supplierCall.sale.lines')
  AND s.maximum_json=json_extract(h.quote_json,'$.supplierCall.sale.maximum')
  AND s.estimated_json IS json_extract(h.quote_json,'$.supplierCall.sale.estimated')
  AND NOT EXISTS(SELECT 1 FROM ds_wallet_nonchargeable_events n WHERE n.user_id=h.user_id AND n.usage_event_id=c.source_id);

CREATE TRIGGER ds_wallet_call_dispatch BEFORE UPDATE OF state ON ds_wallet_holds WHEN NEW.activity='supplier_call'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_CALL_UNVERIFIED') WHERE NEW.state='dispatched' AND NOT EXISTS(
    SELECT 1 FROM ds_wallet_bound_calls WHERE hold_id=NEW.id AND status='dispatched' AND sale_state='pending');
  SELECT RAISE(ABORT,'DS_WALLET_CALL_CHARGE_EVIDENCE') WHERE NEW.release_proof='supplier_no_charge' AND EXISTS(
    SELECT 1 FROM ds_call_sales WHERE call_id=NEW.usage_event_id AND calculated_json IS NOT NULL
      AND json_extract(calculated_json,'$.minorUnits.numerator')<>'0');
END;

CREATE INDEX ds_supplier_call_receipt_identity ON ds_supplier_calls(provider,supplier_request_id)
  WHERE supplier_request_id IS NOT NULL;

CREATE VIEW ds_wallet_calculated_calls AS
SELECT b.call_id,b.hold_id,b.account_id,s.calculated_json,
  json_object('callId',c.id,'accountId',c.account_id,'holdId',h.id,'requestId',c.request_id,'sourceId',c.source_id,
    'activity',c.activity,'funding',c.funding,'provider',c.provider,'model',c.model,'actualModel',c.actual_model,
    'supplierRequestId',c.supplier_request_id,'startedAt',c.started_at,'finishedAt',c.finished_at,
    'rawUsage',json(c.raw_usage_json),'meters',json(c.meters_json),'tokenTotal',c.token_total,
    'supplierCostAmount',c.cost_amount,'supplierCostCurrency',c.currency,'quoteDigest',h.quote_digest,
    'authorizationId',json_extract(h.quote_json,'$.supplierCall.authorizationId'),'quotedAt',s.quoted_at,
    'validUntil',s.valid_until,'lockedLines',json(s.lines_json),'measuredLines',json(s.measured_lines_json),
    'actual',json(s.calculated_json)) AS evidence_json
FROM ds_wallet_bound_calls b JOIN ds_supplier_calls c ON c.id=b.call_id JOIN ds_call_sales s ON s.call_id=b.call_id
  JOIN ds_wallet_holds h ON h.id=b.hold_id
WHERE h.state IN ('dispatched','unknown') AND b.status='completed' AND b.evidence_state='measured'
  AND b.sale_state='calculated' AND s.reason IS NULL AND c.finished_at>=c.started_at
  AND length(trim(c.supplier_request_id))>0
  AND (c.provider<>'openai' OR json_extract(c.raw_usage_json,'$.response_evidence.service_tier') IN ('default','standard'))
  AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls old
    WHERE old.provider=c.provider AND old.supplier_request_id=c.supplier_request_id AND old.id<>c.id
      AND (old.funding<>'account_funded' OR NOT EXISTS (SELECT 1 FROM ds_wallet_holds prior
        WHERE prior.id=old.reservation_id AND prior.activity='supplier_call' AND prior.usage_event_id=old.id)))
  AND json_array_length(c.meters_json)>0 AND json_array_length(s.measured_lines_json)>0;

CREATE TABLE ds_wallet_call_settlements (
  call_id TEXT PRIMARY KEY REFERENCES ds_supplier_calls(id),
  hold_id TEXT NOT NULL UNIQUE REFERENCES ds_wallet_holds(id),
  posting_id TEXT NOT NULL UNIQUE REFERENCES ds_wallet_postings(id),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  charged_micros INTEGER NOT NULL CHECK(charged_micros BETWEEN 0 AND 1000000000000000)
) STRICT;

-- One verified upstream request cannot support a second customer charge.
CREATE UNIQUE INDEX ds_wallet_one_upstream_receipt ON ds_wallet_call_settlements(
  json_extract(evidence_json,'$.provider'),json_extract(evidence_json,'$.supplierRequestId'));

CREATE TRIGGER ds_wallet_call_receipt_source BEFORE INSERT ON ds_wallet_call_settlements
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_CALL_RECEIPT_IMMUTABLE') WHERE EXISTS (
    SELECT 1 FROM ds_wallet_call_settlements WHERE call_id=NEW.call_id OR hold_id=NEW.hold_id OR posting_id=NEW.posting_id
      OR (json_extract(evidence_json,'$.provider')=json_extract(NEW.evidence_json,'$.provider')
      AND json_extract(evidence_json,'$.supplierRequestId')=json_extract(NEW.evidence_json,'$.supplierRequestId')));
  SELECT RAISE(ABORT,'DS_WALLET_CALL_UNVERIFIED') WHERE NEW.posting_id<>'usage:'||NEW.hold_id OR NOT EXISTS (
    SELECT 1 FROM ds_wallet_calculated_calls WHERE call_id=NEW.call_id AND hold_id=NEW.hold_id AND evidence_json=NEW.evidence_json);
END;

CREATE TRIGGER ds_wallet_call_receipt_post AFTER INSERT ON ds_wallet_call_settlements
BEGIN
  INSERT INTO ds_wallet_postings(id,user_id,kind,debit_account,credit_account,amount_micros,hold_id,evidence_digest,created_at,exact_sale_json)
    SELECT NEW.posting_id,user_id,'usage','prepaid_liability','usage_revenue',NEW.charged_micros,id,NEW.evidence_digest,
      max(dispatched_at,CAST(round(unixepoch('subsec')*1000) AS INTEGER)),json_extract(NEW.evidence_json,'$.actual')
    FROM ds_wallet_holds WHERE id=NEW.hold_id;
END;

CREATE TRIGGER ds_wallet_call_posting_source BEFORE INSERT ON ds_wallet_postings
WHEN NEW.kind='usage' AND EXISTS(SELECT 1 FROM ds_wallet_holds WHERE id=NEW.hold_id AND activity='supplier_call')
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_CALL_UNVERIFIED') WHERE NOT EXISTS(
    SELECT 1 FROM ds_wallet_call_settlements WHERE hold_id=NEW.hold_id AND posting_id=NEW.id
      AND evidence_digest=NEW.evidence_digest AND charged_micros=NEW.amount_micros AND
        json_extract(evidence_json,'$.actual')=NEW.exact_sale_json);
END;

CREATE TRIGGER ds_wallet_call_receipt_no_update BEFORE UPDATE ON ds_wallet_call_settlements
BEGIN SELECT RAISE(ABORT,'DS_WALLET_CALL_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER ds_wallet_call_receipt_no_delete BEFORE DELETE ON ds_wallet_call_settlements
BEGIN SELECT RAISE(ABORT,'DS_WALLET_CALL_RECEIPT_IMMUTABLE'); END;
