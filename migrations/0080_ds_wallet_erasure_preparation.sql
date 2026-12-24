-- Materialize an opaque change marker for the effective wallet owner. Existing
-- immutable ledger rows remain the source of the current balance.
CREATE TABLE ds_wallet_erasure_revisions (
  owner_id TEXT PRIMARY KEY REFERENCES users(id),
  revision TEXT NOT NULL CHECK(length(revision)=32)
) STRICT;

CREATE TABLE ds_wallet_erasure_preparations (
  id TEXT PRIMARY KEY CHECK(length(id)=32),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id),
  wallet_revision TEXT NOT NULL CHECK(length(wallet_revision)=43),
  acknowledged INTEGER NOT NULL CHECK(acknowledged IN (0,1)),
  expires_at INTEGER NOT NULL,
  sealed_at INTEGER
) STRICT;
CREATE INDEX ds_wallet_erasure_preparations_owner ON ds_wallet_erasure_preparations(owner_id,expires_at);
CREATE INDEX ds_wallet_erasure_preparations_subject ON ds_wallet_erasure_preparations(issuer,subject,expires_at);

CREATE VIEW ds_active_wallet_erasure_fences AS
SELECT issuer,subject,owner_id FROM ds_wallet_erasure_preparations
WHERE sealed_at IS NULL AND expires_at>unixepoch();

-- The short fence may defer an otherwise legitimate closeout. Physical calls
-- can rebuild their posting from supplier evidence. Older holds keep the
-- authoritative exact amount and evidence digest supplied by their closeout.
CREATE TABLE ds_wallet_erasure_closeouts (
  hold_id TEXT PRIMARY KEY REFERENCES ds_wallet_holds(id),
  exact_sale_json TEXT CHECK(exact_sale_json IS NULL OR json_valid(exact_sale_json)),
  evidence_digest TEXT CHECK(evidence_digest IS NULL OR length(evidence_digest)=64),
  CHECK((exact_sale_json IS NULL)=(evidence_digest IS NULL))
) STRICT;

-- These are the wallet's durable write boundaries, independent of the caller.
-- Existing receipts, reversals and settlements retain their idempotency keys.
CREATE TRIGGER ds_wallet_erasure_fence_posting BEFORE INSERT ON ds_wallet_postings
WHEN EXISTS(SELECT 1 FROM ds_wallet_owners o JOIN ds_active_wallet_erasure_fences f ON f.owner_id=o.owner_id
  WHERE o.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;

CREATE TRIGGER ds_wallet_erasure_revision_posting AFTER INSERT ON ds_wallet_postings
BEGIN
  INSERT INTO ds_wallet_erasure_revisions(owner_id,revision)
    SELECT owner_id,lower(hex(randomblob(16))) FROM ds_wallet_owners WHERE user_id=NEW.user_id
    ON CONFLICT(owner_id) DO UPDATE SET revision=excluded.revision;
END;

CREATE TRIGGER ds_wallet_erasure_fence_order BEFORE INSERT ON ds_wallet_orders
WHEN EXISTS(SELECT 1 FROM ds_wallet_owners o JOIN ds_active_wallet_erasure_fences f ON f.owner_id=o.owner_id
  WHERE o.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;

CREATE TRIGGER ds_wallet_erasure_fence_hold BEFORE INSERT ON ds_wallet_holds
WHEN EXISTS(SELECT 1 FROM ds_wallet_owners o JOIN ds_active_wallet_erasure_fences f ON f.owner_id=o.owner_id
  WHERE o.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;

CREATE TRIGGER ds_wallet_erasure_fence_dispatch BEFORE UPDATE OF state ON ds_wallet_holds
WHEN OLD.state='held' AND NEW.state='dispatched' AND EXISTS(
  SELECT 1 FROM ds_wallet_owners o JOIN ds_active_wallet_erasure_fences f ON f.owner_id=o.owner_id
  WHERE o.user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;

CREATE TRIGGER ds_wallet_erasure_fence_merge BEFORE UPDATE OF state ON ds_account_merges
WHEN OLD.state<>NEW.state AND (OLD.state='COMMITTED' OR NEW.state='COMMITTED') AND EXISTS(
  SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id=OLD.keep_user_id OR f.owner_id IN (
    SELECT o.owner_id FROM ds_account_merge_members m JOIN ds_wallet_owners o ON o.user_id=m.user_id
    WHERE m.merge_id=OLD.id))
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;

CREATE TRIGGER ds_wallet_erasure_revision_merge AFTER UPDATE OF state ON ds_account_merges
WHEN OLD.state<>NEW.state AND (OLD.state='COMMITTED' OR NEW.state='COMMITTED')
BEGIN
  INSERT INTO ds_wallet_erasure_revisions(owner_id,revision)
  SELECT user_id,lower(hex(randomblob(16))) FROM (
    SELECT user_id FROM ds_account_merge_members WHERE merge_id=NEW.id
    UNION SELECT NEW.keep_user_id)
  WHERE 1 ON CONFLICT(owner_id) DO UPDATE SET revision=excluded.revision;
END;

-- A subject with no DS account can also obtain a zero-balance preparation.
-- A first sign-in cannot race its closure and open a wallet behind that fence.
CREATE TRIGGER ds_wallet_erasure_fence_identity BEFORE INSERT ON aeris_identities
WHEN EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences WHERE issuer=NEW.issuer AND subject=NEW.subject)
  AND NOT EXISTS(SELECT 1 FROM aeris_identities WHERE issuer=NEW.issuer AND subject=NEW.subject)
BEGIN SELECT RAISE(ABORT,'DS_WALLET_ERASURE_PREPARED'); END;

-- Seal and release the temporary fence in the same D1 transaction. The
-- existing erasure transaction still closes sessions and unstarted holds.
CREATE TRIGGER ds_wallet_erasure_seal_preparation AFTER INSERT ON ds_account_erasures
BEGIN
  UPDATE ds_wallet_erasure_preparations SET sealed_at=unixepoch()
  WHERE issuer=NEW.issuer AND subject=NEW.subject AND sealed_at IS NULL;
END;
