-- A verified terminal supplier measurement has the same billing significance
-- whether the business stream completed or ended after partial output.
DROP VIEW ds_wallet_calculated_calls;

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
WHERE h.state IN ('dispatched','unknown') AND b.status IN ('completed','failed','canceled') AND b.evidence_state='measured'
  AND (b.status='completed' OR json_extract(c.raw_usage_json,'$.response_evidence.terminal_usage')=1)
  AND b.sale_state='calculated' AND s.reason IS NULL AND c.finished_at>=c.started_at
  AND length(trim(c.supplier_request_id))>0
  AND (c.provider<>'openai' OR json_extract(c.raw_usage_json,'$.response_evidence.service_tier') IN ('default','standard'))
  AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls old
    WHERE old.provider=c.provider AND old.supplier_request_id=c.supplier_request_id AND old.id<>c.id
      AND (old.funding<>'account_funded' OR NOT EXISTS (SELECT 1 FROM ds_wallet_holds prior
        WHERE prior.id=old.reservation_id AND prior.activity='supplier_call' AND prior.usage_event_id=old.id)))
  AND json_array_length(c.meters_json)>0 AND json_array_length(s.measured_lines_json)>0;

-- An account allocates one maximum for prospectively authorized wallet spending.
-- Changing or disabling consent fences existing held calls without resetting spend.
CREATE TABLE ds_wallet_spending_consent (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  revision INTEGER NOT NULL CHECK(revision>=1),
  budget_micros INTEGER NOT NULL CHECK(budget_micros BETWEEN 1 AND 1000000000000000),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  automatic INTEGER NOT NULL CHECK(automatic IN (0,1) AND automatic<=enabled),
  changed_at INTEGER NOT NULL
) STRICT;

ALTER TABLE ds_consumer_quotes ADD COLUMN wallet_spending_revision INTEGER CHECK(wallet_spending_revision>=1);

CREATE INDEX ds_wallet_spending_holds ON ds_wallet_holds(user_id,state)
  WHERE activity='supplier_call' AND json_type(quote_json,'$.supplierCall.consent')='object';

CREATE VIEW ds_wallet_spending_used AS
SELECT h.user_id AS user_id, sum(CASE h.state WHEN 'settled' THEN s.charged_micros ELSE h.maximum_micros END) AS micros
FROM ds_wallet_holds h LEFT JOIN ds_wallet_call_settlements s ON s.hold_id=h.id
WHERE h.activity='supplier_call' AND json_type(h.quote_json,'$.supplierCall.consent')='object'
  AND (h.state IN ('dispatched','unknown','settled')
    OR (h.state='held' AND h.expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER)))
GROUP BY h.user_id;

CREATE TRIGGER ds_wallet_spending_reserve BEFORE INSERT ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND json_type(NEW.quote_json,'$.supplierCall.consent')='object'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_spending_consent p WHERE p.user_id=NEW.user_id AND p.enabled=1
      AND p.revision=json_extract(NEW.quote_json,'$.supplierCall.consent.revision')
      AND (json_extract(NEW.quote_json,'$.supplierCall.consent.automatic')=0 OR p.automatic=1)
      AND NOT EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=NEW.user_id AND r.role IN ('admin','super_admin')));
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_LIMIT') WHERE NEW.maximum_micros>
    (SELECT p.budget_micros-coalesce(u.micros,0) FROM ds_wallet_spending_consent p
      LEFT JOIN ds_wallet_spending_used u ON u.user_id=p.user_id WHERE p.user_id=NEW.user_id);
END;

CREATE TRIGGER ds_wallet_spending_dispatch BEFORE UPDATE OF state ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND NEW.state='dispatched' AND json_type(NEW.quote_json,'$.supplierCall.consent')='object'
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_wallet_spending_consent p WHERE p.user_id=NEW.user_id AND p.enabled=1
      AND p.revision=json_extract(NEW.quote_json,'$.supplierCall.consent.revision')
      AND (json_extract(NEW.quote_json,'$.supplierCall.consent.automatic')=0 OR p.automatic=1)
      AND NOT EXISTS(SELECT 1 FROM ds_access_roles r WHERE r.user_id=NEW.user_id AND r.role IN ('admin','super_admin')));
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED')
  WHERE json_extract(NEW.quote_json,'$.supplierCall.activity')='chat' AND NOT EXISTS (
    SELECT 1 FROM ds_generation_events g WHERE g.id=json_extract(NEW.quote_json,'$.supplierCall.sourceId')
      AND g.user_id=NEW.user_id AND g.purpose='chat' AND g.outcome='started'
      AND g.attempts=1 AND g.stop_requested_at IS NULL AND g.lease_until>unixepoch()
      AND json_extract(g.thinking_config_json,'$.walletPaid')=1);
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED')
  WHERE NEW.usage_event_id='hidden:'||json_extract(NEW.quote_json,'$.supplierCall.requestId')
    AND NOT EXISTS (SELECT 1 FROM ds_intelligent_memory_tasks t WHERE t.account_id=NEW.user_id
      AND t.id=json_extract(NEW.quote_json,'$.supplierCall.requestId')
      AND t.usage_event_id=json_extract(NEW.quote_json,'$.supplierCall.sourceId')
      AND t.task=json_extract(NEW.quote_json,'$.supplierCall.activity') AND t.status='dispatched' AND t.cancel_requested=0);
END;

-- A wallet charge also remains subject to the shared verified supplier balance.
DROP TRIGGER ds_sponsored_generation_hold_insert;
CREATE TRIGGER ds_sponsored_generation_hold_insert BEFORE INSERT ON ds_sponsored_generation_holds
BEGIN
  SELECT RAISE(ABORT,'DS_SPONSORED_GENERATION_INVALID') WHERE NEW.state<>'reserved'
    OR EXISTS(SELECT 1 FROM ds_sponsored_generation_holds WHERE request_id=NEW.request_id)
    OR EXISTS(SELECT 1 FROM ds_wallet_holds WHERE activity='chat' AND usage_event_id=NEW.request_id)
    OR NOT EXISTS(SELECT 1 FROM ds_generation_events
      WHERE id=NEW.request_id AND user_id=NEW.account_id AND provider='deepseek'
        AND outcome='started' AND attempts=0
        AND ((purpose='chat' AND (json_extract(thinking_config_json,'$.platformSponsoredTools')=1
          OR json_extract(thinking_config_json,'$.walletPaid')=1))
          OR (access_class='staff' AND EXISTS(SELECT 1 FROM ds_access_roles r
            WHERE r.user_id=NEW.account_id AND r.role IN ('admin','super_admin')))));
END;

DROP TRIGGER ds_sponsored_generation_hold_transition;
CREATE TRIGGER ds_sponsored_generation_hold_transition BEFORE UPDATE ON ds_sponsored_generation_holds
BEGIN
  SELECT RAISE(ABORT,'DS_SPONSORED_GENERATION_IMMUTABLE') WHERE
    NEW.request_id IS NOT OLD.request_id OR NEW.account_id IS NOT OLD.account_id
    OR NEW.currency IS NOT OLD.currency OR NEW.reserved_micros IS NOT OLD.reserved_micros
    OR NEW.quote_json IS NOT OLD.quote_json OR NEW.created_at IS NOT OLD.created_at
    OR NEW.expires_at IS NOT OLD.expires_at OR NEW.updated_at<OLD.updated_at
    OR NOT ((OLD.state='reserved' AND NEW.state IN ('dispatched','released'))
      OR (OLD.state='dispatched' AND NEW.state IN ('settled','reconciliation_required'))
      OR (OLD.state='reconciliation_required' AND NEW.state='settled')
      OR (OLD.state='dispatched' AND NEW.state='released'
        AND EXISTS(SELECT 1 FROM ds_generation_events g WHERE g.id=NEW.request_id AND g.user_id=NEW.account_id
          AND (json_extract(g.thinking_config_json,'$.walletPaid')=1 OR g.access_class='staff'))
        AND NOT EXISTS(SELECT 1 FROM ds_supplier_calls c LEFT JOIN ds_wallet_holds h ON h.id=c.reservation_id
          WHERE c.source_id=NEW.request_id AND c.account_id=NEW.account_id
            AND (c.funding='platform_sponsored' OR (c.funding='account_funded' AND h.dispatched_at IS NOT NULL)))));
END;

-- Cash-funded usage is realized revenue. Promotional use is a discount.
CREATE VIEW ds_wallet_realized_revenue AS
SELECT p.id AS posting_id,p.user_id,p.created_at,
  (p.amount_micros-p.gift_micros)*CASE WHEN p.credit_account='usage_revenue' THEN 1 ELSE -1 END AS revenue_micros,
  p.gift_micros*CASE WHEN p.credit_account='usage_revenue' THEN 1 ELSE -1 END AS promotion_used_micros
FROM ds_wallet_postings p
WHERE p.debit_account='usage_revenue' OR p.credit_account='usage_revenue';

-- Independently billed tools retain their existing supplier stock reservation.
-- Link the paid call to that exact still-live tool attempt at the dispatch write.
CREATE TRIGGER ds_wallet_spending_tool_dispatch BEFORE UPDATE OF state ON ds_wallet_holds
WHEN NEW.activity='supplier_call' AND NEW.state='dispatched'
  AND json_type(NEW.quote_json,'$.supplierCall.consent')='object'
  AND NEW.usage_event_id='tool_'||json_extract(NEW.quote_json,'$.supplierCall.sourceId')
  AND json_extract(NEW.quote_json,'$.supplierCall.activity') IN ('search','read','ocr','vision','parse','video_asr','video_frames')
BEGIN
  SELECT RAISE(ABORT,'DS_WALLET_SPENDING_NOT_AUTHORIZED') WHERE NOT EXISTS (
    SELECT 1 FROM ds_tool_charge_events t WHERE t.id=json_extract(NEW.quote_json,'$.supplierCall.sourceId')
      AND t.account_id=NEW.user_id AND coalesce(t.activity,t.operation)=json_extract(NEW.quote_json,'$.supplierCall.activity')
      AND t.state='dispatched' AND t.reservation_id='supplier-hold:'||t.id
      AND t.reservation_expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER)
      AND json_extract(t.quote_json,'$.fundingMode')='account_funded'
      AND json_array_length(t.quote_json,'$.supplierBudget.lanes')>0);
END;
