-- Receiving a valid erasure event fences future use in the same transaction.
-- In-flight and uncertain calls keep their evidence and reserve for closeout.
CREATE TRIGGER ds_erased_account_fence_commerce AFTER INSERT ON ds_account_erasures
WHEN NEW.user_id IS NOT NULL
BEGIN
  UPDATE ds_wallet_spending_consent
  SET enabled=0,automatic=0,revision=revision+1,changed_at=max(changed_at,CAST(round(unixepoch('subsec')*1000) AS INTEGER))
  WHERE user_id=NEW.user_id;

  UPDATE ds_wallet_holds
  SET state='released',release_proof='not_dispatched',finished_at=max(created_at,CAST(round(unixepoch('subsec')*1000) AS INTEGER))
  WHERE user_id=NEW.user_id AND state='held' AND dispatched_at IS NULL;

  UPDATE ds_abuse_reports SET reporter_user_id=NULL WHERE reporter_user_id=NEW.user_id;
END;
