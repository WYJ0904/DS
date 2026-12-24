-- Independently metered DeepSeek search and fetch can omit a supplier request ID.
-- Accept the exact locally dispatched, measured receipt for new calls only.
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
WHERE h.state IN ('dispatched','unknown') AND b.sale_state='calculated'
  AND s.reason IS NULL AND c.finished_at>=c.started_at
  AND (
    (b.status IN ('completed','failed','canceled') AND b.evidence_state='measured'
      AND (b.status='completed' OR json_extract(c.raw_usage_json,'$.response_evidence.terminal_usage')=1)
      AND json_array_length(c.meters_json)>0
      AND (length(trim(c.supplier_request_id))>0 OR (
        c.supplier_request_id IS NULL AND b.status='completed' AND c.provider='deepseek'
        AND c.activity IN ('search','read') AND c.model IS NULL AND c.actual_model IS NULL
        AND json_extract(c.raw_usage_json,'$.customer_sale_basis')='standalone_web_v1'
        AND json_extract(c.raw_usage_json,'$.http_status')=200
        AND json_type(c.raw_usage_json,'$.result_count')='integer'
        AND json_extract(c.raw_usage_json,'$.result_count') BETWEEN 1 AND CASE c.activity WHEN 'search' THEN 50 ELSE 1 END
        AND json_array_length(c.meters_json)=1
        AND json_extract(c.meters_json,'$[0].meter')='successful_requests'
        AND json_extract(c.meters_json,'$[0].unit')='request'
        AND json_extract(c.meters_json,'$[0].units')='1'
        AND json_array_length(s.measured_lines_json)=1
        AND json_extract(s.measured_lines_json,'$[0].reference.meter.provider')='deepseek'
        AND json_extract(s.measured_lines_json,'$[0].reference.meter.service')=
          CASE c.activity WHEN 'search' THEN 'standalone_search' ELSE 'standalone_fetch' END
        AND json_extract(s.measured_lines_json,'$[0].units')='1'
        AND EXISTS (SELECT 1 FROM ds_tool_charge_events t
          WHERE t.id=c.source_id AND c.id='tool_'||t.id AND t.account_id=c.account_id AND t.operation=c.activity
            AND json_extract(t.quote_json,'$.fundingMode')='account_funded'
            AND t.state IN ('dispatched','settlement_pending','reconciliation_required'))
      )))
    OR (b.status='completed' AND b.evidence_state='reconciliation_required' AND c.provider='deepseek'
      AND c.activity='voice_tts' AND c.model IS NULL AND c.actual_model IS NULL AND c.meters_json IS NULL
      AND json_extract(c.raw_usage_json,'$.customer_sale_basis')='submitted_tts_v1'
      AND json_type(c.raw_usage_json,'$.submitted_characters')='integer'
      AND json_extract(c.raw_usage_json,'$.submitted_characters') BETWEEN 1 AND 10000
      AND json_array_length(s.measured_lines_json)=1
      AND json_extract(s.measured_lines_json,'$[0].reference.meter.service')='standalone_tts'
      AND json_extract(s.measured_lines_json,'$[0].reference.meter.meter')='characters'
      AND json_extract(s.measured_lines_json,'$[0].reference.meter.unit')='character'
      AND json_extract(s.measured_lines_json,'$[0].units')=CAST(json_extract(c.raw_usage_json,'$.submitted_characters') AS TEXT))
  )
  AND (c.provider<>'openai' OR json_extract(c.raw_usage_json,'$.response_evidence.service_tier') IN ('default','standard'))
  AND NOT EXISTS (SELECT 1 FROM ds_supplier_calls old
    WHERE old.provider=c.provider AND old.supplier_request_id=c.supplier_request_id AND old.id<>c.id
      AND (old.funding<>'account_funded' OR NOT EXISTS (SELECT 1 FROM ds_wallet_holds prior
        WHERE prior.id=old.reservation_id AND prior.activity='supplier_call' AND prior.usage_event_id=old.id)))
  AND json_array_length(s.measured_lines_json)>0;
