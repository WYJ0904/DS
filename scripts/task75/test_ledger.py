import sqlite3
import unittest

from ledger import reconcile, verify_reconstruction


class LedgerTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
        CREATE TABLE task12_users(id,deleted);
        INSERT INTO task12_users VALUES('a',0);
        CREATE TABLE aeris_identities(issuer,subject);
        INSERT INTO aeris_identities VALUES('https://thewyj.uk','a');
        CREATE TABLE ds_wallet_owners(user_id,owner_id);
        INSERT INTO ds_wallet_owners VALUES(1,1),(2,1);
        CREATE TABLE ds_wallet_postings(id,user_id,debit_account,credit_account,amount_micros,gift_micros,funding_receipt_id);
        INSERT INTO ds_wallet_postings VALUES(1,2,'cash','prepaid_liability',500000,0,'receipt');
        CREATE TABLE ds_wallet_effective_holds(id,user_id,state,maximum_micros);
        INSERT INTO ds_wallet_effective_holds VALUES(1,2,'unknown',100000),(2,1,'unknown',30000),(3,1,'unknown',200380);
        CREATE TABLE ds_wallet_hold_gifts(hold_id,gift_micros);
        CREATE TABLE ds_wallet_split_balances(owner_id,paid_micros,gift_micros,paid_reserved_micros,gift_reserved_micros,frozen_micros,balance_micros,available_micros);
        INSERT INTO ds_wallet_split_balances VALUES(1,500000,0,330380,0,330380,500000,169620);
        CREATE TABLE ds_wallet_order_history(id,receipt_id,state,amount_micros,user_id,provider);
        INSERT INTO ds_wallet_order_history VALUES(1,'receipt','confirmed',500000,2,'p');
        CREATE TABLE ds_wallet_funding_receipts(id,amount_micros,user_id,provider,transaction_digest);
        INSERT INTO ds_wallet_funding_receipts VALUES('receipt',500000,2,'p','tx');
        CREATE TABLE ds_active_wallet_erasure_fences(id);
        CREATE TABLE ds_account_merges(state);
        """)

    def check(self):
        return reconcile(self.db, self.db)

    def test_legacy(self):
        self.assertEqual(self.check()["owners"], 1)
        for sql in [
            "delete from ds_wallet_effective_holds where id=2",
            "update task12_users set deleted=1",
            "update ds_wallet_order_history set state='cancelled'",
            "update ds_wallet_funding_receipts set amount_micros=9",
            "update ds_wallet_split_balances set available_micros=0",
            "insert into ds_active_wallet_erasure_fences values(1)",
            "update ds_wallet_postings set credit_account='cash'",
        ]:
            with self.subTest(sql=sql):
                self.db.execute(sql)
                with self.assertRaises(ValueError):
                    self.check()
                self.db.rollback()

    def test_shared_expiry(self):
        self.db.executescript("""
        CREATE VIEW ds_wallet_journal AS SELECT * FROM ds_wallet_postings;
        CREATE TABLE ds_wallet_operations(id);
        CREATE TABLE ds_wallet_actions(operation_id);
        CREATE TABLE ds_wallet_current(user_id,maximum,gift,state);
        CREATE TABLE ds_wallet_lot_funds(owner_id,remaining,locked,expires_at);
        INSERT INTO ds_wallet_postings VALUES(2,1,'gift','prepaid_liability',30,30,NULL);
        INSERT INTO ds_wallet_lot_funds VALUES(1,30,0,1);
        CREATE TABLE ds_lifecycle_pins(sealed_at);
        """)
        self.assertEqual(self.check()["links"], 1)
        self.db.execute("update ds_wallet_lot_funds set locked=31")
        with self.assertRaises(ValueError):
            self.check()
        self.db.rollback()
        self.db.execute("insert into ds_lifecycle_pins values(null)")
        with self.assertRaises(ValueError):
            self.check()

    def test_reconstruction_and_anti_resurrection(self):
        self.db.executescript("""
        CREATE TABLE task73_tombstones(subject);
        CREATE TABLE task22_shares(id,state,deleted_at);
        INSERT INTO task22_shares VALUES('s1','active','');
        CREATE TABLE task32_membership_refunds(id,refund_amount_cents,currency);
        INSERT INTO task32_membership_refunds VALUES('ref1',800,'CNY');
        CREATE TABLE ds_wallet_current(id,business,state,maximum,gift);
        INSERT INTO ds_wallet_current VALUES('op-ref','membership','refunded',800,0);
        CREATE TABLE ds_wallet_invite_deliveries(operation_id,outcome,attempts,retry_at,updated_at);
        INSERT INTO ds_wallet_invite_deliveries VALUES('op-ref','revoked',1,0,100);
        """)
        report = verify_reconstruction(self.db, self.db, now_ms=500)
        self.assertFalse(report["promotion"])
        self.assertEqual(report["unknownHoldsPreserved"], 3)
        self.assertEqual(report["unknownMicrosPreserved"], 330380)
        self.assertEqual(report["refundRows"], 1)
        self.assertEqual(report["inviteRefundDeliveries"], 1)

        with self.assertRaisesRegex(ValueError, "RESURRECTED_EXTERNAL_TOMBSTONE"):
            verify_reconstruction(self.db, self.db, external_tombstones={"a"})
        with self.assertRaisesRegex(ValueError, "RESURRECTED_REVOKED_SHARE"):
            verify_reconstruction(self.db, self.db, external_revoked_shares={"s1"})

        self.db.execute("INSERT INTO task73_tombstones VALUES('a')")
        with self.assertRaisesRegex(ValueError, "RESURRECTED_LOCAL_TOMBSTONE"):
            verify_reconstruction(self.db, self.db)
        self.db.rollback()

        self.db.execute(
            "INSERT INTO ds_wallet_invite_deliveries VALUES('missing-op','revoked',1,0,100)"
        )
        with self.assertRaisesRegex(ValueError, "ORPHAN_INVITE_REFUND_DELIVERY"):
            verify_reconstruction(self.db, self.db)
        self.db.rollback()


if __name__ == "__main__":
    unittest.main()
