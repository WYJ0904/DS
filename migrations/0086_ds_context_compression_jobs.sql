-- Work is fenced by branch, ownership, role and the existing summary/ledger checks.
-- The queue carries only pointers and never duplicates the original transcript.
CREATE TABLE ds_context_compression_jobs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  role_ref TEXT NOT NULL,
  before_position INTEGER NOT NULL CHECK(before_position>1),
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK(state IN ('queued','running','paused','done','failed')),
  reason TEXT,
  priority_at INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_token TEXT,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(user_id,conversation_id,branch_id),
  FOREIGN KEY(conversation_id,branch_id) REFERENCES chat_history_branches(conversation_id,id) ON DELETE CASCADE,
  CHECK((state='running')=(lease_token IS NOT NULL AND lease_until IS NOT NULL))
) STRICT;
CREATE INDEX ds_context_compression_jobs_due
  ON ds_context_compression_jobs(next_at,priority_at DESC,updated_at)
  WHERE state IN ('queued','running','paused');

CREATE TRIGGER ds_context_jobs_account_closed AFTER INSERT ON ds_admin_events WHEN NEW.action='delete' BEGIN
  DELETE FROM ds_context_compression_jobs WHERE user_id=NEW.user_id;
END;
CREATE TRIGGER ds_context_jobs_accounts_merged AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>'COMMITTED' AND NEW.state='COMMITTED' BEGIN
  DELETE FROM ds_context_compression_jobs WHERE user_id IN (SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id);
END;
