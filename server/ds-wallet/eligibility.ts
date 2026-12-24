import { commercialEligibilityTerms, formalEligibilityTerms } from "../contracts/ds-eligibility";

export function commercialAgreement(userSql: string) {
  return `EXISTS (SELECT 1 FROM ds_age_attestation agreement WHERE agreement.user_id=${userSql}
    AND agreement.revoked_at IS NULL AND agreement.declared_18_or_older=1
    AND agreement.terms_version='${commercialEligibilityTerms.version}')`;
}

/** Bind ?3 to the authenticated wallet reader in the same query as the money fields. */
export const walletReadAllowed = `NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)
  AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions WHERE user_id=?3 AND restored_at IS NULL)`;

/** The server admission path checks the quote and user authorization separately.
 * New DS identities remain pending after onboarding. Check the durable email claim,
 * age declaration and current formal terms again in the money write itself. */
export function walletOwnerEligible(ownerSql: string) {
  return `EXISTS (SELECT 1 FROM users customer WHERE customer.id=${ownerSql} AND
    (customer.status='active' OR (customer.status='pending' AND customer.email_verified_at IS NOT NULL
      AND customer.email_verified_at<>'' AND EXISTS (
        SELECT 1 FROM ds_eligibility_emails e JOIN ds_age_attestation a ON a.user_id=e.owner_user_id
        WHERE e.normalized_email=lower(trim(customer.verified_email)) AND e.owner_user_id=customer.id
          AND a.revoked_at IS NULL AND a.declared_18_or_older=1
          AND a.terms_version IN ('${formalEligibilityTerms.version}','${commercialEligibilityTerms.version}'))
      AND NOT EXISTS (
        SELECT 1 FROM users other WHERE other.id<>customer.id AND other.email_verified_at IS NOT NULL
          AND other.email_verified_at<>'' AND lower(trim(other.verified_email))=lower(trim(customer.verified_email))
          AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks l JOIN ds_account_merges j ON j.id=l.merge_id
            JOIN ds_eligibility_merge_sync s ON s.merge_id=j.id AND s.merge_version=j.version
            WHERE l.user_id=other.id AND j.keep_user_id=customer.id AND j.state='COMMITTED'))))
    AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions d WHERE d.user_id=customer.id AND d.restored_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id=customer.id))`;
}

export function ordinaryRechargeOwner(ownerSql: string) {
  return `(${walletOwnerEligible(ownerSql)} AND NOT EXISTS(
    SELECT 1 FROM ds_access_roles WHERE user_id=${ownerSql} AND role IN ('admin','super_admin'))
    AND NOT EXISTS(SELECT 1 FROM ds_active_wallet_erasure_fences WHERE owner_id=${ownerSql}))`;
}

/** Shared-wallet eligibility includes DS-eligible accounts AND Aeris-initialized wallet-only
 * accounts (status='pending' without bypassing DS chat/AI email+age onboarding). */
export function sharedWalletOwnerEligible(ownerSql: string) {
  return `(${walletOwnerEligible(ownerSql)} OR EXISTS (
    SELECT 1 FROM users customer
    JOIN ds_shared_wallet_accounts swa ON swa.user_id = customer.id
    WHERE customer.id = ${ownerSql}
      AND customer.status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM ds_admin_deletions d WHERE d.user_id = customer.id AND d.restored_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM ds_account_merge_locks l WHERE l.user_id = customer.id)
  ))`;
}
