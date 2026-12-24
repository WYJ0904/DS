-- Companion evidence for a physical supplier dispatch. Existing quota, supplier budget and
-- wallet reservations keep their existing identities and remain the authorities for postings.
CREATE TABLE ds_supplier_calls (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('deepseek','openai','google')),
  model TEXT,
  actual_model TEXT,
  token_total INTEGER CHECK(token_total>=0),
  activity TEXT NOT NULL,
  thinking TEXT,
  funding TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL CHECK(status IN ('dispatched','completed','failed','canceled','unknown')),
  evidence_state TEXT NOT NULL CHECK(evidence_state IN ('pending','measured','reconciliation_required')),
  supplier_request_id TEXT,
  raw_usage_json TEXT CHECK(raw_usage_json IS NULL OR json_valid(raw_usage_json)),
  meters_json TEXT CHECK(meters_json IS NULL OR (json_valid(meters_json) AND json_type(meters_json)='array')),
  legacy_evidence_json TEXT CHECK(legacy_evidence_json IS NULL OR json_valid(legacy_evidence_json)),
  cost_amount TEXT,
  currency TEXT,
  price_version_id TEXT,
  reservation_id TEXT,
  settlement_id TEXT,
  CHECK ((cost_amount IS NULL)=(currency IS NULL))
) STRICT;
CREATE INDEX ds_supplier_calls_time ON ds_supplier_calls(started_at,provider);
CREATE INDEX ds_supplier_calls_account ON ds_supplier_calls(account_id,started_at);
CREATE INDEX ds_supplier_calls_source ON ds_supplier_calls(source_id,account_id);

-- Link the pre-existing authoritative settlement at the same commit point.
CREATE TRIGGER ds_supplier_calls_openai_settlement AFTER UPDATE OF state ON ds_openai_usage_reservations
WHEN NEW.state='settled' AND OLD.state<>'settled'
BEGIN
  UPDATE ds_supplier_calls SET settlement_id=NEW.request_id,price_version_id=NEW.price_version
    WHERE source_id=NEW.request_id AND account_id=NEW.user_id AND reservation_id=NEW.request_id;
END;
CREATE TRIGGER ds_supplier_calls_sponsored_settlement AFTER UPDATE OF state ON ds_sponsored_generation_holds
WHEN NEW.state='settled' AND OLD.state<>'settled'
BEGIN
  UPDATE ds_supplier_calls SET settlement_id=NEW.request_id
    WHERE source_id=NEW.request_id AND account_id=NEW.account_id AND reservation_id=NEW.request_id;
END;
CREATE TRIGGER ds_supplier_calls_tool_settlement AFTER UPDATE OF state ON ds_tool_charge_events
WHEN NEW.state='settled' AND OLD.state<>'settled'
BEGIN
  UPDATE ds_supplier_calls SET settlement_id=NEW.settlement_id
    WHERE source_id=NEW.id AND account_id=NEW.account_id AND reservation_id=NEW.reservation_id;
END;

-- Before 0065 a generation kept only its last response. Retain the historical
-- operation as a reconciliation item; do not apportion aggregated evidence to retries.
INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,model,activity,thinking,
  funding,started_at,finished_at,status,evidence_state,supplier_request_id,price_version_id,reservation_id,settlement_id,legacy_evidence_json)
SELECT 'legacy_generation:'||g.id,g.user_id,g.id,g.id,g.provider,g.external_model_id,g.purpose,g.thinking_requested,
  g.access_class,g.started_at*1000,g.finished_at*1000,
  CASE g.outcome WHEN 'completed' THEN 'completed' WHEN 'canceled' THEN 'canceled'
    WHEN 'failed' THEN 'failed' WHEN 'timed_out' THEN 'failed' ELSE 'unknown' END,
  'reconciliation_required',g.upstream_id,r.price_version,coalesce(r.request_id,s.request_id),
  CASE WHEN r.state='settled' THEN r.request_id WHEN s.state='settled' THEN s.request_id END,
  json_object('attempts',g.attempts,'input',g.input_tokens,'output',g.output_tokens,'cached_input',g.cached_input_tokens,
    'reasoning',g.thinking_tokens,'cache_write',r.cache_write_tokens)
FROM ds_generation_events g LEFT JOIN ds_openai_usage_reservations r ON r.request_id=g.id
LEFT JOIN ds_sponsored_generation_holds s ON s.request_id=g.id
WHERE g.attempts>0;

INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,model,activity,funding,
  started_at,status,evidence_state,supplier_request_id,legacy_evidence_json)
SELECT 'legacy_unbilled:'||u.id,u.account_id,u.operation_key,u.id,u.provider,u.model,coalesce(t.task,u.activity),
  'unbilled',u.created_at,CASE WHEN u.state='settled' THEN 'completed' ELSE 'unknown' END,
  'reconciliation_required',u.supplier_request_id,u.usage_json FROM ds_unbilled_usage u
LEFT JOIN ds_intelligent_memory_tasks t ON t.usage_event_id=u.id;

INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,
  started_at,finished_at,status,evidence_state,supplier_request_id,reservation_id,settlement_id,legacy_evidence_json)
SELECT 'legacy_tool:'||id,account_id,operation_key,id,json_extract(quote_json,'$.meters[0].quote.meter.provider'),coalesce(activity,operation),
  coalesce(json_extract(quote_json,'$.fundingMode'),'legacy'),created_at,updated_at,
  CASE WHEN state='settled' THEN 'completed' ELSE 'unknown' END,
  'reconciliation_required',provider_request_id,reservation_id,settlement_id,measured_json
FROM ds_tool_charge_events WHERE json_extract(quote_json,'$.meters[0].quote.meter.provider') IN ('openai','google','deepseek')
  AND (provider_request_id IS NOT NULL OR state IN ('dispatched','settled','settlement_pending'));

-- Standalone search/fetch retained the HTTP outcome and native success-count contract.
INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,
  started_at,finished_at,status,evidence_state,raw_usage_json,meters_json)
SELECT 'legacy_web:'||w.request_id,w.user_id,w.request_id,w.request_id,'deepseek',
  CASE w.endpoint WHEN 'fetch' THEN 'read' ELSE 'search' END,'admin_supplier',
  w.reserved_at*1000,w.finished_at*1000,
  CASE w.state WHEN 'charged' THEN 'completed' WHEN 'no_charge' THEN 'failed' ELSE 'unknown' END,
  CASE WHEN w.state IN ('charged','no_charge') THEN 'measured' ELSE 'reconciliation_required' END,
  json_object('http_status',w.http_status),
  CASE WHEN w.state IN ('charged','no_charge') THEN json_array(json_object(
    'meter','successful_requests','unit','request','units',CASE w.state WHEN 'charged' THEN '1' ELSE '0' END)) END
FROM ds_web_standalone_calls w WHERE w.http_status IS NOT NULL;

-- A native file ID is evidence of a separate text-recognition upload. The
-- original file row did not report pages, a per-request debit or a finish time.
INSERT INTO ds_supplier_calls(id,account_id,request_id,source_id,provider,activity,funding,
  started_at,status,evidence_state,reservation_id)
SELECT 'legacy_file:'||f.id,f.user_id,f.id,f.id,'deepseek','parse','admin_supplier',
  f.dispatched_at*1000,'completed','reconciliation_required',h.file_id
FROM chat_history_files f LEFT JOIN chat_file_parse_holds h ON h.file_id=f.id
WHERE f.adapter='deepseek_flash' AND f.purpose='text_recognition' AND f.dispatched_at IS NOT NULL
  AND f.provider_id IS NOT NULL;

-- Wallet and supplier-sponsored closeouts can follow usage delivery on retry.
CREATE TRIGGER ds_supplier_tool_settlement AFTER UPDATE OF settlement_id ON ds_tool_charge_events
WHEN NEW.settlement_id IS NOT NULL AND OLD.settlement_id IS NULL BEGIN
  UPDATE ds_supplier_calls SET settlement_id=NEW.settlement_id WHERE id='tool_'||NEW.id;
END;
