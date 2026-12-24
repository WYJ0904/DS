-- Read on the pre-Task 27 schema using an authorized finance/release connection.
SELECT merge_id,source_user_id,keep_user_id,CAST(balance AS TEXT) AS balance_micros,
       CAST(held AS TEXT) AS reserved_micros,CAST(settled_usage AS TEXT) AS settled_usage_micros FROM (
  SELECT j.id AS merge_id,m.user_id AS source_user_id,j.keep_user_id,
    (SELECT coalesce(sum(CASE kind WHEN 'funding' THEN amount_micros ELSE -amount_micros END),0)
       FROM ds_wallet_postings WHERE user_id=m.user_id) AS balance,
    (SELECT coalesce(sum(maximum_micros),0) FROM ds_wallet_holds
       WHERE user_id=m.user_id AND (state IN ('dispatched','unknown') OR (state='held'
         AND (dispatched_at IS NOT NULL OR expires_at>CAST(round(unixepoch('subsec')*1000) AS INTEGER))))) AS held,
    (SELECT coalesce(sum(amount_micros),0) FROM ds_wallet_postings
       WHERE user_id=m.user_id AND kind='usage') AS settled_usage
    FROM ds_account_merge_members m JOIN ds_account_merges j ON j.id=m.merge_id
    WHERE j.state='COMMITTED' AND m.user_id<>j.keep_user_id
) WHERE balance<>0 OR held>0 OR settled_usage>0 ORDER BY merge_id,source_user_id;
