import { walletOwnerEligible } from "./eligibility";

export type WalletInitSource = "wallet_access" | "wallet_business" | "admin_init";

export type SharedSubjectStatus =
  | "active"
  | "initialized"
  | "missing"
  | "erased"
  | "erasure_fenced"
  | "merge_locked"
  | "identity_conflict"
  | "suspended"
  | "deleted"
  | "test_restricted"
  | "ineligible";

export interface SharedWalletIdentityState {
  issuer: string;
  subject: string;
  walletInitialized: boolean;
  walletEligible: boolean;
  hasDsAccount: boolean;
  created: boolean;
  userId: string | null;
  ownerId: string | null;
  userStatus: string | null;
  sharedSubjectStatus: SharedSubjectStatus;
  errorCode: string | null;
  flags: {
    erased: boolean;
    erasureFenced: boolean;
    mergeLocked: boolean;
    identityConflict: boolean;
    suspended: boolean;
    deleted: boolean;
    testRestricted: boolean;
    isPrivileged: boolean;
    dsOnboardingComplete: boolean;
    walletOnlyInit: boolean;
  };
  balance: {
    paidMicros: number;
    giftMicros: number;
    reservedMicros: number;
    availableMicros: number;
    paidAvailableMicros: number;
    giftAvailableMicros: number;
    frozenMicros: number;
  } | null;
}

const clock = "CAST(round(unixepoch('subsec')*1000) AS INTEGER)";

interface IdentityInspectRow {
  userId: string | null;
  ownerId: string | null;
  userStatus: string | null;
  erased: number;
  erasureFenced: number;
  mergeLocked: number;
  deleted: number;
  testRestricted: number;
  isPrivileged: number;
  dsEligible: number;
  walletOnlyInit: number;
  ownerExists: number;
}

async function readBalanceSnapshot(db: D1Database, ownerId: string) {
  return db.prepare(`
    SELECT paid_micros AS paidMicros, gift_micros AS giftMicros,
      reserved_micros AS reservedMicros, available_micros AS availableMicros,
      paid_available_micros AS paidAvailableMicros, gift_available_micros AS giftAvailableMicros,
      frozen_micros AS frozenMicros
    FROM ds_wallet_split_balances WHERE owner_id = ?1
  `).bind(ownerId).first<NonNullable<SharedWalletIdentityState["balance"]>>();
}

async function hasSharedWalletTable(db: D1Database): Promise<boolean> {
  const row = await db.prepare(
    "SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name='ds_shared_wallet_accounts'",
  ).first<number>("ok").catch(() => null);
  return row === 1;
}

function classifyIdentity(
  issuer: string,
  subject: string,
  row: IdentityInspectRow | null,
  created: boolean,
  balance: SharedWalletIdentityState["balance"],
): SharedWalletIdentityState {
  const erased = Boolean(row?.erased);
  if (!row?.userId) {
    return {
      issuer,
      subject,
      walletInitialized: false,
      walletEligible: !erased,
      hasDsAccount: false,
      created: false,
      userId: null,
      ownerId: null,
      userStatus: null,
      sharedSubjectStatus: erased ? "erased" : "missing",
      errorCode: erased ? "ACCOUNT_ERASED" : "WALLET_NOT_INITIALIZED",
      flags: {
        erased,
        erasureFenced: false,
        mergeLocked: false,
        identityConflict: false,
        suspended: false,
        deleted: false,
        testRestricted: false,
        isPrivileged: false,
        dsOnboardingComplete: false,
        walletOnlyInit: false,
      },
      balance: null,
    };
  }

  const identityConflict = Boolean(row.ownerId && row.ownerId !== row.userId) || !row.ownerId;
  const suspended = row.userStatus === "suspended";
  const deleted = Boolean(row.deleted);
  const mergeLocked = Boolean(row.mergeLocked);
  const erasureFenced = Boolean(row.erasureFenced);
  const testRestricted = Boolean(row.testRestricted);
  const dsOnboardingComplete = Boolean(row.dsEligible);
  const walletOnlyInit = Boolean(row.walletOnlyInit);

  let sharedSubjectStatus: SharedSubjectStatus = "active";
  let errorCode: string | null = null;
  let walletEligible = true;

  if (erased) {
    sharedSubjectStatus = "erased";
    errorCode = "ACCOUNT_ERASED";
    walletEligible = false;
  } else if (deleted) {
    sharedSubjectStatus = "deleted";
    errorCode = "TARGET_DELETED";
    walletEligible = false;
  } else if (suspended) {
    sharedSubjectStatus = "suspended";
    errorCode = "TARGET_SUSPENDED";
    walletEligible = false;
  } else if (identityConflict) {
    sharedSubjectStatus = "identity_conflict";
    errorCode = "IDENTITY_CONFLICT";
    walletEligible = false;
  } else if (mergeLocked) {
    sharedSubjectStatus = "merge_locked";
    errorCode = "MERGE_LOCKED";
    walletEligible = false;
  } else if (erasureFenced) {
    sharedSubjectStatus = "erasure_fenced";
    errorCode = "ERASURE_FENCED";
    walletEligible = false;
  } else if (testRestricted) {
    sharedSubjectStatus = "test_restricted";
    errorCode = "TEST_ACCOUNT_RESTRICTED";
    walletEligible = false;
  } else if (!dsOnboardingComplete && !walletOnlyInit) {
    sharedSubjectStatus = "ineligible";
    errorCode = "DS_ONBOARDING_PENDING";
    walletEligible = false;
  } else if (walletOnlyInit && row.userStatus === "pending") {
    sharedSubjectStatus = "initialized";
  }

  return {
    issuer,
    subject,
    walletInitialized: Boolean(row.ownerExists && row.ownerId),
    walletEligible,
    hasDsAccount: true,
    created,
    userId: row.userId,
    ownerId: row.ownerId,
    userStatus: row.userStatus,
    sharedSubjectStatus,
    errorCode,
    flags: {
      erased,
      erasureFenced,
      mergeLocked,
      identityConflict,
      suspended,
      deleted,
      testRestricted,
      isPrivileged: Boolean(row.isPrivileged),
      dsOnboardingComplete,
      walletOnlyInit,
    },
    balance,
  };
}

async function queryIdentityRow(db: D1Database, issuer: string, subject: string, tableReady: boolean): Promise<IdentityInspectRow> {
  const walletOnlyExpr = tableReady
    ? "EXISTS(SELECT 1 FROM ds_shared_wallet_accounts swa WHERE swa.user_id=i.user_id)"
    : "0";
  const row = await db.prepare(`
    SELECT
      i.user_id AS userId,
      m.owner_id AS ownerId,
      u.status AS userStatus,
      EXISTS(SELECT 1 FROM ds_account_erasures e WHERE e.issuer=?1 AND e.subject=?2) AS erased,
      CASE WHEN m.owner_id IS NOT NULL AND EXISTS(
        SELECT 1 FROM ds_active_wallet_erasure_fences f WHERE f.owner_id=m.owner_id
      ) THEN 1 ELSE 0 END AS erasureFenced,
      CASE WHEN i.user_id IS NOT NULL AND (
        EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=i.user_id)
        OR (m.owner_id IS NOT NULL AND EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=m.owner_id))
      ) THEN 1 ELSE 0 END AS mergeLocked,
      CASE WHEN i.user_id IS NOT NULL AND EXISTS(
        SELECT 1 FROM ds_admin_deletions d WHERE d.user_id IN (i.user_id, coalesce(m.owner_id, i.user_id)) AND d.restored_at IS NULL
      ) THEN 1 ELSE 0 END AS deleted,
      CASE WHEN m.owner_id IS NOT NULL AND EXISTS(
        SELECT 1 FROM ds_wallet_test_credits t JOIN ds_wallet_owners x ON x.user_id=t.owner_id WHERE x.owner_id=m.owner_id
      ) THEN 1 ELSE 0 END AS testRestricted,
      CASE WHEN i.user_id IS NOT NULL AND EXISTS(
        SELECT 1 FROM ds_access_roles r WHERE r.user_id IN (i.user_id, coalesce(m.owner_id, i.user_id)) AND r.role IN ('admin','super_admin')
      ) THEN 1 ELSE 0 END AS isPrivileged,
      CASE WHEN m.owner_id IS NOT NULL AND ${walletOwnerEligible("m.owner_id")} THEN 1 ELSE 0 END AS dsEligible,
      CASE WHEN i.user_id IS NOT NULL AND ${walletOnlyExpr} THEN 1 ELSE 0 END AS walletOnlyInit,
      CASE WHEN m.owner_id IS NOT NULL AND EXISTS(SELECT 1 FROM ds_wallet_split_balances b WHERE b.owner_id=m.owner_id) THEN 1 ELSE 0 END AS ownerExists
    FROM (SELECT 1) AS anchor
    LEFT JOIN aeris_identities i ON i.issuer=?1 AND i.subject=?2
    LEFT JOIN ds_wallet_owners m ON m.user_id=i.user_id
    LEFT JOIN users u ON u.id=i.user_id
  `).bind(issuer, subject).first<IdentityInspectRow>();
  return row ?? {
    userId: null, ownerId: null, userStatus: null, erased: 0, erasureFenced: 0, mergeLocked: 0,
    deleted: 0, testRestricted: 0, isPrivileged: 0, dsEligible: 0, walletOnlyInit: 0, ownerExists: 0,
  };
}

export async function inspectSharedWalletIdentity(
  db: D1Database,
  issuer: string,
  subject: string,
): Promise<SharedWalletIdentityState> {
  const tableReady = await hasSharedWalletTable(db);
  const row = await queryIdentityRow(db, issuer, subject, tableReady);
  const balance = row.ownerId && row.ownerExists ? await readBalanceSnapshot(db, row.ownerId) : null;
  return classifyIdentity(issuer, subject, row, false, balance);
}

/** Idempotently ensures a DS identity mapping and shared wallet exist for a verified Aeris
 * subject WITHOUT creating any financial posting or auto-merging by unverified email/username.
 * Concurrent calls serialize cleanly inside D1's single transactional batch. */
export async function ensureSharedWalletAccount(
  db: D1Database,
  input: { issuer: string; subject: string; source: WalletInitSource; initializedBy: string },
): Promise<SharedWalletIdentityState> {
  const { issuer, subject, source, initializedBy } = input;
  const tableReady = await hasSharedWalletTable(db);
  const existing = await queryIdentityRow(db, issuer, subject, tableReady);

  if (existing.erased) {
    return classifyIdentity(issuer, subject, existing, false, null);
  }

  // Already mapped: NEVER create a second user, wallet, or ledger posting; NEVER change users.status.
  if (existing.userId) {
    if (tableReady && existing.userStatus === "pending" && !existing.dsEligible && !existing.walletOnlyInit
      && !existing.deleted && !existing.mergeLocked && !existing.erasureFenced
      && existing.ownerId === existing.userId) {
      // Existing DS pending user without onboarding: explicitly record shared-wallet eligibility
      // without promoting users.status='active' (DS onboarding remains enforced for DS chat/AI).
      await db.prepare(`
        INSERT OR IGNORE INTO ds_shared_wallet_accounts(user_id,issuer,subject,source,initialized_by,created_at)
        SELECT i.user_id,i.issuer,i.subject,?3,?4,${clock}
        FROM aeris_identities i JOIN users u ON u.id=i.user_id
        WHERE i.issuer=?1 AND i.subject=?2 AND u.status='pending'
          AND NOT EXISTS(SELECT 1 FROM ds_account_erasures e WHERE e.issuer=?1 AND e.subject=?2)
          AND NOT EXISTS(SELECT 1 FROM ds_admin_deletions d WHERE d.user_id=i.user_id AND d.restored_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=i.user_id)
      `).bind(issuer, subject, source, initializedBy.slice(0, 128)).run();
      const updated = await queryIdentityRow(db, issuer, subject, true);
      const balance = updated.ownerId && updated.ownerExists ? await readBalanceSnapshot(db, updated.ownerId) : null;
      return classifyIdentity(issuer, subject, updated, false, balance);
    }
    const balance = existing.ownerId && existing.ownerExists ? await readBalanceSnapshot(db, existing.ownerId) : null;
    return classifyIdentity(issuer, subject, existing, false, balance);
  }

  if (!tableReady) {
    return {
      ...classifyIdentity(issuer, subject, existing, false, null),
      walletEligible: false,
      errorCode: "SCHEMA_UPGRADE_REQUIRED",
    };
  }

  // Unmapped and not erased: atomically create users (pending) + aeris_identities + ds_shared_wallet_accounts.
  // SQLite serializes writers so concurrent initializations converge on the exact same user_id with zero duplicates.
  const candidateUserId = crypto.randomUUID();
  const canCreate = `NOT EXISTS(SELECT 1 FROM aeris_identities WHERE issuer=?1 AND subject=?2)
    AND NOT EXISTS(SELECT 1 FROM ds_account_erasures WHERE issuer=?1 AND subject=?2)`;
  const results = await db.batch([
    db.prepare(`INSERT INTO users(id,status) SELECT ?3,'pending' WHERE ${canCreate}`)
      .bind(issuer, subject, candidateUserId),
    db.prepare(`INSERT INTO aeris_identities(issuer,subject,user_id) SELECT ?1,?2,?3 WHERE ${canCreate}`)
      .bind(issuer, subject, candidateUserId),
    db.prepare(`INSERT OR IGNORE INTO ds_shared_wallet_accounts(user_id,issuer,subject,source,initialized_by,created_at)
      SELECT i.user_id,i.issuer,i.subject,?3,?4,${clock}
      FROM aeris_identities i
      WHERE i.issuer=?1 AND i.subject=?2
        AND NOT EXISTS(SELECT 1 FROM ds_account_erasures WHERE issuer=?1 AND subject=?2)`)
      .bind(issuer, subject, source, initializedBy.slice(0, 128)),
  ]);

  const created = Number(results[1]?.meta?.changes ?? 0) === 1;
  const finalRow = await queryIdentityRow(db, issuer, subject, true);
  const balance = finalRow.ownerId && finalRow.ownerExists ? await readBalanceSnapshot(db, finalRow.ownerId) : null;
  return classifyIdentity(issuer, subject, finalRow, created, balance);
}
