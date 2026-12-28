-- DS 0093. Read-only. Compare by owner in the isolated restore.
WITH journal AS (
 SELECT m.owner_id,
   sum((j.amount_micros-j.gift_micros)*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) paid,
   sum(j.gift_micros*CASE j.credit_account WHEN 'prepaid_liability' THEN 1 ELSE -1 END) gift
 FROM ds_wallet_journal j JOIN ds_wallet_owners m ON m.user_id=j.user_id GROUP BY m.owner_id
), lots AS (
 SELECT owner_id,sum(remaining) total,sum(locked) held,
   sum(CASE WHEN expires_at<=CAST(round(unixepoch('subsec')*1000) AS INTEGER) THEN remaining-locked ELSE 0 END) expired
 FROM ds_wallet_lot_funds GROUP BY owner_id
)
SELECT count(*) AS invalid_owners FROM ds_wallet_split_balances b
LEFT JOIN journal j USING(owner_id) LEFT JOIN lots l USING(owner_id)
WHERE b.paid_micros<>coalesce(j.paid,0) OR b.gift_micros+coalesce(l.expired,0)<>coalesce(j.gift,0)
 OR coalesce(l.total,0)<>coalesce(j.gift,0) OR coalesce(l.held,0)<>b.gift_reserved_micros
 OR min(b.paid_available_micros,b.gift_available_micros)<0
 OR b.balance_micros<>b.available_micros+b.reserved_micros;
SELECT count(*) AS invalid_lots FROM ds_wallet_lot_funds WHERE locked>remaining OR locked<0;
SELECT count(*) AS invalid_postings FROM ds_wallet_journal
 WHERE debit_account=credit_account OR amount_micros<gift_micros OR gift_micros<0
 OR (debit_account='prepaid_liability')=(credit_account='prepaid_liability');
SELECT count(*) AS missing_actions FROM ds_wallet_operations o
 WHERE NOT EXISTS(SELECT 1 FROM ds_wallet_actions a WHERE a.operation_id=o.id);
SELECT count(*) AS invalid_fks FROM pragma_foreign_key_check;
SELECT state,count(*) AS operations,sum(amount) AS amount FROM ds_wallet_current GROUP BY state;
SELECT product,business,kind,count(*) AS postings,sum(amount_micros) AS amount,sum(gift_micros) AS gift
 FROM ds_wallet_journal GROUP BY product,business,kind;
