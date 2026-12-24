import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const initialMigration = "0001_initial.sql";
export const roleKeyMigration = "0002_require_memory_role_key.sql";
export const authMigration = "0003_aeris_sso.sql";
export const attestationMigration = "0004_ds_age_attestation.sql";
export const emailMigration = "0005_ds_email_verification.sql";
export const ownershipMigration = "0006_ds_account_ownership.sql";
export const reviewMigration = "0007_ds_ownership_recovery_review.sql";
export const mergePreviewMigration = "0008_ds_merge_preview.sql";
export const mergePreviewCancellationMigration = "0009_ds_merge_preview_stale_cancellation.sql";
export const accountMergeMigration = "0010_ds_account_merge.sql";
export const eligibilityMigration = "0011_ds_eligibility.sql";
export const sourceAdminMigration = "0012_ds_source_admin_revocation.sql";
const accountRestrictionMigration = "0013_ds_account_restrictions.sql";
const basicAdminMigration = "0014_ds_basic_admin.sql";
const modelRegistryMigration = "0015_ds_model_registry.sql";
const generationEventsMigration = "0016_ds_generation_events.sql";
const modelPresentationMigration = "0017_ds_model_presentation.sql";
const generationThinkingMigration = "0018_ds_generation_thinking.sql";
const modelAvailabilityMigration = "0019_ds_model_provider_availability.sql";
export const chatHistoryMigration = "0020_ds_chat_history.sql";
export const chatWebMigration = "0021_ds_chat_web_tools.sql";
export const chatFilesMigration = "0022_ds_chat_files.sql";
export const rolesMigration = "0023_ds_roles.sql";
const fileAdaptersMigration = "0024_ds_file_adapters.sql";
const chatQuotaMigration = "0025_ds_chat_quota.sql";
const webDispatchMigration = "0026_ds_web_dispatch.sql";
const proDocumentsMigration = "0027_ds_pro_documents.sql";
const roleArchiveGuardMigration = "0028_ds_role_archive_guard.sql";
const voiceProductionMigration = "0029_ds_voice_production.sql";
const deepSeekImportMigration = "0030_ds_deepseek_import.sql";
const deepSeekImportJobsMigration = "0031_ds_deepseek_import_jobs.sql";
const deepSeekImportMaintenanceMigration = "0032_ds_history_import_maintenance.sql";
const deepSeekOriginalsMigration = "0033_ds_history_originals.sql";
const deepSeekMaintenanceGuard = "0034_ds_history_import_maintenance_guard.sql";
export const openAIProviderMigration = "0035_ds_openai_provider_compatibility.sql";
const openAIBudgetMigration = "0036_ds_openai_budget.sql";
export const largeChatFilesMigration = "0037_ds_chat_large_files.sql";
export const profileMemoryMigration = "0038_ds_profile_memory.sql";
export const roleMemoryMigration = "0039_ds_role_memory.sql";
const conversationMemoryMigration = "0041_ds_conversation_memory.sql";
export const historyIndexMigration = "0042_ds_history_retrieval_index.sql";
export const historyRetrievalPermissionsMigration = "0043_ds_history_retrieval_permissions.sql";
export const intelligentMemoryMigration = "0044_ds_intelligent_memory.sql";
export const intelligentMemoryTasksMigration = "0045_ds_intelligent_memory_tasks.sql";
export const memoryAutomationMigration = "0046_ds_memory_automation.sql";
export const contextCompressionMigration = "0047_ds_context_compression.sql";
const unifiedAttachmentsMigration = "0048_ds_unified_attachment_results.sql";
const unifiedToolChargingMigration = "0049_ds_unified_tool_charging.sql";
const unifiedWebMigration = "0050_ds_unified_web_results.sql";
export const attachmentVisionMigration = "0051_ds_unified_attachment_vision.sql";
export const fundedWalletMigration = "0053_ds_funded_wallet.sql";
const sponsoredGenerationMigration = "0055_ds_sponsored_generation_holds.sql";
const priceCatalogMigration = "0054_ds_price_catalog.sql";
const priceAuthoritiesMigration = "0068_ds_price_authorities.sql";
export const walletLedgerMigration = "0071_ds_wallet_ledger.sql";
const giftAllocationMigration = "0073_ds_wallet_gift_allocation.sql";
const addedColumns = [
  [giftAllocationMigration, "ds_wallet_postings", ["gift_micros", "gift_order_id"]],
  [giftAllocationMigration, "ds_wallet_orders", ["gift_bonus_micros"]],
  [walletLedgerMigration, "ds_access_roles", ["billing_reconcile", "billing_adjust"]],
  [walletLedgerMigration, "ds_account_merge_members", ["wallet_consent_until"]],
  [walletLedgerMigration, "ds_wallet_postings", ["currency", "exact_sale_json", "source_posting_id", "operation_key",
    "business_ref", "actor_id", "reason"]],
  [priceAuthoritiesMigration, "ds_price_sync_receipts", ["source_url", "review_scope", "reviewed_by"]],
  ["0052_ds_tool_media_metering.sql", "ds_tool_charge_events", ["activity"]],
  [attachmentVisionMigration, "ds_unified_attachment_results", ["part_count"]],
  ["0040_ds_session_idle.sql", "ds_sessions", ["last_activity_at", "grant_source_expires_at", "grant_expires_at"]],
  [largeChatFilesMigration, "chat_file_staging_maintenance_guard", ["orphan_cursor"]],
  [deepSeekOriginalsMigration, "ds_history_import_items", ["recoverable_attachments", "recovered_attachments", "unrecovered_attachments"]],
  [deepSeekOriginalsMigration, "ds_history_import_maintenance", ["originals_cursor"]],
  [proDocumentsMigration, "chat_history_file_text", ["parser_revision"]],
  [chatQuotaMigration, "ds_generation_events", ["access_class", "free_month", "free_user_key", "free_email_key", "free_token_hold"]],
  [fileAdaptersMigration, "chat_history_files", ["adapter", "status_checked_at"]],
  [rolesMigration, "chat_history_attempts", ["role_ref", "role_version"]],
  [modelAvailabilityMigration, "ds_model_connections", ["discovery_generation"]],
  [modelAvailabilityMigration, "ds_generation_events", ["discovery_generation", "upstream_status"]],
  [modelPresentationMigration, "ds_models", ["catalog_category", "catalog_family", "catalog_version", "recommended",
    "sort_order", "chat_compatibility", "effort_metadata"]],
  [generationThinkingMigration, "ds_generation_events", ["retry_of", "external_model_id", "thinking_protocol",
    "thinking_requested", "thinking_config_json", "thinking_capability_version", "output_token_cap", "finish_reason"]],
  [chatHistoryMigration, "conversations", ["revision", "pinned", "archived_at", "deleted_at", "active_branch_id",
    "role_ref", "title_custom", "last_history_request_id"]],
];
const deployedInitialHash = "348e3fec3545860b3aee68406c2ac7e86ff30da526ac708d3061c92e05f7c6d0";

export const baseTables = ["users", "aeris_identities", "conversations", "chat_messages", "memory_entries"];
const schemaObjects = {
  "0093_ds_shared_wallet.sql": {
    "table": [
      "ds_wallet_operations",
      "ds_wallet_upgrade_sources",
      "ds_wallet_actions",
      "ds_wallet_gift_lots",
      "ds_wallet_lot_holds",
      "ds_wallet_lot_changes"
    ],
    "view": [
      "ds_wallet_current",
      "ds_wallet_shared_postings",
      "ds_wallet_journal",
      "ds_wallet_lot_funds",
      "ds_wallet_lot_order",
      "ds_wallet_funds"
    ],
    "trigger": [
      "ds_wallet_v1_no_legacy_bonus",
      "ds_wallet_lot_reserve",
      "ds_wallet_lot_post",
      "ds_wallet_operation_admit",
      "ds_wallet_operation_open",
      "ds_wallet_action_guard",
      "ds_wallet_action_revision",
      "ds_wallet_shared_erasure",
      "ds_wallet_shared_merge",
      "ds_wallet_operations_no_update",
      "ds_wallet_operations_no_delete",
      "ds_wallet_actions_no_update",
      "ds_wallet_actions_no_delete",
      "ds_wallet_upgrade_sources_no_update",
      "ds_wallet_upgrade_sources_no_delete",
      "ds_wallet_gift_lots_no_update",
      "ds_wallet_gift_lots_no_delete",
      "ds_wallet_lot_holds_no_update",
      "ds_wallet_lot_holds_no_delete",
      "ds_wallet_lot_changes_no_update",
      "ds_wallet_lot_changes_no_delete"
    ],
    "index": [
      "ds_wallet_v1_provider_transfer",
      "ds_wallet_operations_owner",
      "ds_wallet_actions_latest",
      "ds_wallet_lots_owner",
      "ds_wallet_lot_changes_by_lot",
      "ds_wallet_lot_holds_by_lot"
    ]
  },
  "0092_ds_wallet_failed_call_decisions.sql": {
    table: ["ds_wallet_failed_call_decisions"],
    view: ["ds_wallet_failed_call_candidates", "ds_wallet_customer_waiver_receipts"],
    trigger: ["ds_wallet_failed_call_decision_source", "ds_wallet_failed_call_decision_apply",
      "ds_wallet_failed_call_decision_no_update", "ds_wallet_failed_call_decision_no_delete"],
  },
  "0097_ds_invite_refund_delivery.sql": {
    table: ["ds_wallet_invite_deliveries"],
    index: ["ds_wallet_membership_refunds"],
    trigger: ["ds_wallet_invite_source", "ds_wallet_invite_terminal", "ds_wallet_invite_keep"],
  },
  "0096_ds_lifecycle.sql": {
    table: ["ds_lifecycle_pins"],
    index: ["ds_lifecycle_open"],
    view: ["ds_lifecycle_wallet"],
    trigger: ["ds_lifecycle_pin", "ds_lifecycle_seal", "ds_lifecycle_role_insert", "ds_lifecycle_role_update"],
  },
  "0095_ds_storage_cleanup.sql": {
    table: ["ds_storage_evictions"],
    index: ["ds_storage_cleanup_pending"],
    trigger: ["ds_storage_cleanup_claim", "ds_storage_cleanup_complete"],
  },
  "0094_ds_shared_storage.sql": {
    table: ["ds_storage_control", "ds_storage_operations", "ds_storage_staff"],
    view: ["ds_storage_owners"],
    index: ["ds_storage_staff_pending", "ds_storage_active", "ds_storage_queue", "ds_storage_owner"],
    trigger: ["ds_storage_staff_insert", "ds_storage_staff_update", "ds_storage_staff_delete",
      "ds_storage_library_open", "ds_storage_library_ready", "ds_storage_library_cancel", "ds_storage_library_delete", "ds_storage_original_open", "ds_storage_original_ready", "ds_storage_original_cancel", "ds_storage_original_retry", "ds_storage_original_delete", "ds_storage_legacy_delete"],
  },
  "0075_ds_recharge_orders.sql": {
    table: ["ds_recharge_channels", "ds_recharge_order_flow", "ds_recharge_reference_history", "ds_recharge_review_events", "ds_recharge_review_deliveries"],
    index: ["ds_recharge_active_matching_codes", "ds_recharge_reference_history_order", "ds_recharge_review_delivery_status"],
    trigger: ["ds_recharge_snapshot_order", "ds_recharge_snapshot_fixed_order",
      "ds_recharge_review_requires_request", "ds_recharge_queue_review", "ds_recharge_archive_reference"],
  },
  "0079_ds_commercial_erasure.sql": { trigger: ["ds_erased_account_fence_commerce"] },
  "0080_ds_wallet_erasure_preparation.sql": {
    table: ["ds_wallet_erasure_revisions", "ds_wallet_erasure_preparations", "ds_wallet_erasure_closeouts"],
    view: ["ds_active_wallet_erasure_fences"],
    index: ["ds_wallet_erasure_preparations_owner", "ds_wallet_erasure_preparations_subject"],
    trigger: ["ds_wallet_erasure_fence_posting", "ds_wallet_erasure_revision_posting", "ds_wallet_erasure_fence_order",
      "ds_wallet_erasure_fence_hold", "ds_wallet_erasure_fence_dispatch", "ds_wallet_erasure_fence_merge",
      "ds_wallet_erasure_revision_merge", "ds_wallet_erasure_fence_identity", "ds_wallet_erasure_seal_preparation"],
  },
  "0078_ds_supplier_dispatch_limits.sql": {
    table: ["ds_supplier_dispatch_policies", "ds_supplier_dispatch_cost_bounds"],
    index: ["ds_supplier_bounds_window", "ds_supplier_bounds_pending", "ds_supplier_calls_provider_window",
      "ds_supplier_calls_provider_active"],
    trigger: ["ds_supplier_dispatch_admission", "ds_supplier_dispatch_resolve_bound", "ds_supplier_dispatch_review_bound",
      "ds_wallet_supplier_pause_before_dispatch"],
  },
  "0074_ds_wallet_spending.sql": {
    table: ["ds_wallet_spending_consent"],
    view: ["ds_wallet_spending_used", "ds_wallet_realized_revenue"],
    index: ["ds_wallet_spending_holds"],
    trigger: ["ds_wallet_spending_reserve", "ds_wallet_spending_dispatch", "ds_wallet_spending_tool_dispatch"],
  },
  [giftAllocationMigration]: {
    table: ["ds_wallet_hold_gifts"],
    view: ["ds_wallet_split_balances", "ds_wallet_usage_refundable_paid"],
    index: ["ds_wallet_one_order_gift", "ds_wallet_gift_postings"],
    trigger: ["ds_wallet_hold_gift_no_update", "ds_wallet_hold_gift_no_delete", "ds_wallet_hold_requires_split_balance",
      "ds_wallet_hold_gift_source", "ds_wallet_hold_gift_record", "ds_wallet_posting_gift_source", "ds_wallet_split_merge_compensation"],
  },
  "0076_ds_account_erasure.sql": {
    table: ["ds_account_erasures", "ds_account_erasure_objects"],
    index: ["ds_account_erasure_user"],
    trigger: ["ds_erased_subject_no_login", "ds_erased_account_no_restore"],
  },
  "0072_ds_wallet_supplier_calls.sql": {
    table: ["ds_wallet_call_settlements"],
    view: ["ds_wallet_bound_calls", "ds_wallet_calculated_calls"],
    index: ["ds_wallet_one_call_authorization", "ds_wallet_one_upstream_receipt", "ds_supplier_call_receipt_identity"],
    trigger: ["ds_wallet_new_supplier_call", "ds_wallet_call_dispatch", "ds_wallet_call_receipt_source",
      "ds_wallet_call_receipt_post", "ds_wallet_call_posting_source", "ds_wallet_call_receipt_no_update",
      "ds_wallet_call_receipt_no_delete"],
  },
  [initialMigration]: {
    table: baseTables,
    index: [
      "aeris_identities_user",
      "conversations_user_recent",
      "chat_messages_conversation_time",
      "memory_entries_user_scope",
    ],
  },
  [roleKeyMigration]: {
    trigger: ["memory_entries_role_key_insert", "memory_entries_role_key_update"],
  },
  [authMigration]: {
    table: ["ds_login_transactions", "ds_sessions"],
    index: [
      "ds_login_transactions_expiry",
      "ds_login_transactions_replacement",
      "ds_sessions_expiry",
      "ds_sessions_user",
      "ds_sessions_identity",
    ],
  },
  [attestationMigration]: {
    table: ["ds_age_attestation"],
    index: ["ds_age_attestation_current", "ds_age_attestation_history"],
    trigger: ["ds_age_attestation_preserve_evidence"],
  },
  [emailMigration]: {
    trigger: ["ds_email_challenges_consume"],
    table: ["ds_email_challenges", "ds_email_send_events"],
    index: [
      "ds_email_challenges_open_user", "ds_email_challenges_expiry",
      "ds_email_send_events_user_window", "ds_email_send_events_target_window",
    ],
  },
  [ownershipMigration]: {
    table: ["ds_ownership_attempts", "ds_ownership_proofs"],
    index: [
      "ds_ownership_attempts_window", "ds_ownership_attempts_session", "ds_ownership_attempts_age",
      "ds_ownership_attempts_open", "ds_ownership_proofs_session", "ds_ownership_proofs_user",
      "ds_ownership_proofs_target",
    ],
    trigger: ["ds_ownership_proof_recorded", "ds_ownership_session_revoked", "ds_ownership_account_changed"],
  },
  [reviewMigration]: {
    table: ["ds_ownership_review_cases"],
    index: ["ds_ownership_review_cases_session", "ds_ownership_review_cases_user", "ds_ownership_review_cases_target", "ds_ownership_attempts_review"],
    trigger: ["ds_ownership_review_case_recorded", "ds_ownership_review_case_revoked", "ds_ownership_review_session_revoked", "ds_ownership_review_account_changed"],
  },
  [mergePreviewMigration]: {
    table: ["ds_merge_preview_plans", "ds_merge_preview_events"],
    index: ["ds_merge_preview_open_session", "ds_merge_preview_session_history", "ds_merge_preview_actor_window"],
    trigger: ["ds_merge_preview_plan_created", "ds_merge_preview_plan_transition", "ds_merge_preview_plan_changed",
      "ds_merge_preview_proof_closed", "ds_merge_preview_session_closed"],
  },
  [accountMergeMigration]: {
    table: ["ds_account_merge_sandbox", "ds_account_merge_test_accounts", "ds_account_merges", "ds_account_merge_members",
      "ds_account_merge_authorizations", "ds_account_merge_locks", "ds_account_merge_history", "ds_account_merge_events"],
    index: ["ds_account_merge_by_target", "ds_account_merge_by_actor", "ds_account_merge_auth_by_job",
      "ds_account_merge_locks_by_job", "ds_account_merge_history_by_conversation", "ds_account_merge_events_by_job"],
    trigger: ["ds_account_merge_prepared", "ds_account_merge_transition", "ds_account_merge_claim",
      "ds_account_merge_release", "ds_account_merge_audited"],
  },
  [eligibilityMigration]: {
    table: ["ds_access_roles", "ds_access_role_events", "ds_eligibility_merge_sync", "ds_eligibility_emails",
      "ds_eligibility_grant_revocations"],
    index: ["ds_users_verified_email_normalized", "ds_account_merge_members_user", "ds_eligibility_grant_merge",
      "ds_eligibility_email_original", "ds_eligibility_email_owner", "ds_eligibility_email_transfer"],
    trigger: ["ds_eligibility_protect_merge_privilege", "ds_eligibility_preserve_last_super_admin",
      "ds_eligibility_prevent_source_role_insert", "ds_eligibility_prevent_source_role_update",
      "ds_eligibility_preserve_role_history", "ds_eligibility_check_merge_sync", "ds_eligibility_apply_merge_sync",
      "ds_eligibility_restore_email_after_compensation"],
  },
  [sourceAdminMigration]: { trigger: ["ds_eligibility_revoke_admin_at_commit"] },
  [accountRestrictionMigration]: {
    table: ["ds_account_restrictions"],
    index: ["ds_account_restrictions_user_latest"],
    trigger: ["ds_account_restriction_transition", "ds_account_restriction_apply", "ds_account_restriction_requires_release",
      "ds_account_restriction_no_update", "ds_account_restriction_no_delete"],
  },
  [basicAdminMigration]: {
    table: ["ds_admin_profiles", "ds_admin_events", "ds_admin_deletions", "ds_admin_grant_revocations"],
    index: ["ds_admin_single_owner_binding", "ds_admin_revocations_pending"],
    trigger: ["ds_admin_authorize_operation", "ds_admin_apply_operation", "ds_admin_preserve_deleted_status",
      "ds_admin_preserve_deleted_identity_update", "ds_admin_preserve_deleted_identity_delete",
      "ds_admin_events_no_update", "ds_admin_events_no_delete"],
  },
  [modelRegistryMigration]: {
    table: ["ds_model_connections", "ds_models", "ds_model_events"],
    trigger: ["ds_model_preserve_rollout", "ds_model_events_no_update", "ds_model_events_no_delete"],
  },
  [generationEventsMigration]: {
    table: ["ds_generation_events"],
    index: ["ds_generation_started_by_user", "ds_generation_started", "ds_generation_leases"],
  },
  [generationThinkingMigration]: {
    index: ["ds_generation_retry_of"],
  },
  [modelAvailabilityMigration]: {
    index: ["ds_generation_model_verification"],
  },
  [chatHistoryMigration]: {
    table: ["chat_history_branches", "chat_history_branch_messages", "chat_history_attempts",
      "chat_history_branch_attempts", "chat_history_invalidations"],
    index: ["conversations_history_recent", "conversations_history_archive", "conversations_history_trash",
      "chat_messages_history_identity", "chat_messages_history_user_search", "chat_history_branches_conversation", "chat_history_branches_parent",
      "chat_history_branches_fork", "chat_history_branch_messages_message", "chat_history_attempts_conversation",
      "chat_history_attempts_branch", "chat_history_attempts_message", "chat_history_attempts_retry",
      "chat_history_attempts_active", "chat_history_branch_attempts_attempt", "chat_history_invalidations_user", "chat_history_invalidations_purge",
      "ds_account_merge_history_by_source_conversation"],
    trigger: ["conversations_history_active_branch_insert", "conversations_history_active_branch_update",
      "chat_history_merge_claim"],
  },
  [chatWebMigration]: {
    table: ["chat_history_web_evidence", "chat_history_web_replay"],
    index: ["chat_history_web_replay_expiry", "chat_history_web_replay_conversation"],
    trigger: ["chat_history_web_evidence_finalize", "chat_history_web_replay_retention",
      "chat_history_web_replay_delete", "chat_history_web_replay_merge"],
  },
  [chatQuotaMigration]: {
    index: ["ds_generation_free_user", "ds_generation_free_email", "ds_generation_purpose_rate"],
  },
  [fileAdaptersMigration]: {
    table: ["chat_history_file_text"],
    index: ["chat_history_file_text_expiry"],
    trigger: ["chat_history_file_adapter_immutable", "chat_history_file_text_authorize", "chat_history_file_text_clear"],
  },
  [webDispatchMigration]: {
    table: ["ds_web_standalone_calls"],
    trigger: ["ds_web_standalone_call_immutable", "ds_web_standalone_call_retain"],
  },
  [roleArchiveGuardMigration]: { trigger: ["ds_account_merge_role_archive_guard"] },
  [voiceProductionMigration]: {
    table: ["ds_voice_production_control", "ds_voice_production_consents", "ds_voice_production_requests"],
    index: ["ds_voice_production_consent_active", "ds_voice_production_requests_day", "ds_voice_production_requests_actor_time",
      "ds_voice_production_requests_leases"],
    trigger: ["ds_voice_production_control_revise", "ds_voice_production_control_preserve",
      "ds_voice_production_control_monotonic", "ds_voice_production_consent_transition", "ds_voice_production_consent_preserve",
      "ds_voice_production_requests_transition", "ds_voice_production_requests_preserve"],
  },
  [deepSeekImportMigration]: {
    table: ["ds_deepseek_source_sessions", "ds_deepseek_source_messages", "ds_deepseek_source_branches"],
    index: ["ds_deepseek_source_user_message", "ds_deepseek_source_message_fk"],
  },
  [deepSeekMaintenanceGuard]: { table: ["ds_history_import_maintenance_guard"] },
  [conversationMemoryMigration]: {
    table: ["ds_conversation_memories", "ds_conversation_memory_settings", "ds_conversation_memory_summaries",
      "ds_conversation_memory_clear_tokens"],
    index: ["ds_conversation_memories_scope", "ds_conversation_memories_source", "ds_conversation_memory_clear_scope"],
    trigger: ["ds_conversation_memory_insert_revision", "ds_conversation_memory_update_revision",
      "ds_conversation_memory_owner_changed", "ds_conversation_memory_summary_retention",
      "ds_conversation_memory_merge_privacy", "ds_conversation_memory_account_closed", "ds_conversation_memory_session_revoked"],
  },
  [historyIndexMigration]: {
    table: [
      "ds_history_index_documents", "ds_history_index_fts",
      "ds_history_index_short_fts", "ds_history_index_dirty",
      "ds_history_index_backfill",
    ],
    index: [
      "ds_history_index_owner", "ds_history_index_conversation",
      "ds_history_index_role", "ds_history_index_dirty_owner",
      "ds_history_index_dirty_conversation", "ds_history_index_scan_attempt",
      "ds_history_index_scan_profile", "ds_history_index_scan_role",
      "ds_history_index_scan_memory",
    ],
    trigger: [
      "ds_history_index_document_insert", "ds_history_index_document_delete", "ds_history_index_document_update",
      "ds_history_index_title_insert", "ds_history_index_title_update",
      "ds_history_index_title_delete", "ds_history_index_message_insert",
      "ds_history_index_message_update", "ds_history_index_message_delete",
      "ds_history_index_attempt_insert", "ds_history_index_attempt_update",
      "ds_history_index_attempt_delete", "ds_history_index_profile_insert",
      "ds_history_index_profile_update", "ds_history_index_profile_delete",
      "ds_history_index_role_insert", "ds_history_index_role_update",
      "ds_history_index_role_delete", "ds_history_index_conversation_insert",
      "ds_history_index_conversation_update", "ds_history_index_conversation_delete",
      "ds_history_index_summary_insert", "ds_history_index_summary_update",
      "ds_history_index_summary_delete", "ds_history_index_conversation_state",
      "ds_history_index_conversation_purge", "ds_history_index_import_insert",
      "ds_history_index_import_update", "ds_history_index_role_status",
      "ds_history_index_account_close", "ds_history_index_account_merge",
    ],
  },
  [historyRetrievalPermissionsMigration]: {
    table: [
      "ds_history_retrieval_settings", "ds_history_retrieval_boundaries",
      "ds_history_retrieval_runs", "ds_history_retrieval_references",
    ],
    trigger: [
      "ds_history_retrieval_profile_privacy", "ds_history_retrieval_profile_recall_off",
      "ds_history_retrieval_role_privacy", "ds_history_retrieval_role_clear",
      "ds_history_retrieval_role_recall_off", "ds_history_retrieval_conversation_privacy",
      "ds_history_retrieval_conversation_clear", "ds_history_retrieval_conversation_recall_off",
      "ds_history_retrieval_conversation_boundary_purge", "ds_history_retrieval_role_removed",
      "ds_history_retrieval_role_purged", "ds_history_retrieval_merge",
      "ds_history_retrieval_account_closed",
    ],
    index: [
      "ds_history_retrieval_old_profile_deletions", "ds_history_retrieval_old_role_deletions",
      "ds_history_retrieval_old_conversation_deletions", "ds_history_retrieval_reference_conversation",
    ],
  },
  [intelligentMemoryMigration]: {
    table: ["ds_intelligent_memory_proposals", "ds_intelligent_memory_facts", "ds_intelligent_memory_changes"],
    index: ["ds_intelligent_memory_proposal_owner", "ds_intelligent_memory_proposal_source", "ds_intelligent_memory_proposal_target",
      "ds_intelligent_memory_proposal_result", "ds_intelligent_memory_fact_source", "ds_intelligent_memory_change_owner",
      "ds_intelligent_memory_change_proposal", "ds_intelligent_memory_change_target"],
    trigger: ["ds_intelligent_memory_profile_privacy", "ds_intelligent_memory_profile_purge", "ds_intelligent_memory_role_privacy",
      "ds_intelligent_memory_role_purge", "ds_intelligent_memory_conversation_privacy", "ds_intelligent_memory_conversation_purge",
      "ds_intelligent_memory_boundary_insert", "ds_intelligent_memory_boundary_advance", "ds_intelligent_memory_source_conversation_change",
      "ds_intelligent_memory_source_conversation_remove", "ds_intelligent_memory_source_message_change",
      "ds_intelligent_memory_source_branch_message_remove", "ds_intelligent_memory_source_import",
      "ds_intelligent_memory_account_removed", "ds_intelligent_memory_accounts_merged", "ds_intelligent_memory_role_removed"],
  },
  [intelligentMemoryTasksMigration]: {
    table: ["ds_intelligent_memory_tasks"],
    index: ["ds_intelligent_memory_task_account_recent"],
  },
  [memoryAutomationMigration]: {
    table: ["ds_memory_automation_settings", "ds_memory_automation_cursors"],
    trigger: ["ds_memory_automation_account_closed", "ds_memory_automation_merge", "ds_memory_automation_owner_changed"],
  },
  [unifiedAttachmentsMigration]: {
    table: ["ds_unified_attachment_results"],
    index: ["ds_unified_attachment_results_expiry"],
    trigger: ["ds_unified_attachment_result_authorize", "ds_unified_attachment_result_clear"],
  },
  [unifiedToolChargingMigration]: {
    table: ["ds_tool_charge_events"],
    index: ["ds_tool_charge_account_recent"],
  },
  [unifiedWebMigration]: {
    table: ["ds_unified_web_results"],
    index: ["ds_unified_web_results_expiry", "ds_unified_web_results_attempt", "ds_unified_web_results_conversation",
      "ds_unified_web_results_branch", "ds_unified_web_results_message"],
    trigger: ["ds_unified_web_results_retention", "ds_unified_web_results_conversation_trash",
      "ds_unified_web_results_account_merge"],
  },
  [attachmentVisionMigration]: {
    table: ["ds_unified_attachment_sources", "ds_unified_attachment_vision_results", "ds_unified_attachment_result_parts"],
    trigger: ["ds_unified_attachment_source_authorize", "ds_unified_attachment_vision_authorize", "ds_unified_attachment_source_clear"],
  },
  [fundedWalletMigration]: {
    table: ["ds_wallet_funding_receipts", "ds_wallet_holds", "ds_wallet_postings"],
    index: ["ds_wallet_active_holds", "ds_wallet_postings_owner"],
    trigger: ["ds_wallet_hold_requires_balance", "ds_wallet_hold_transition", "ds_wallet_posting_source",
      "ds_wallet_funding_record", "ds_wallet_usage_settle", "ds_wallet_funding_no_update", "ds_wallet_funding_no_delete",
      "ds_wallet_postings_no_update", "ds_wallet_postings_no_delete", "ds_wallet_holds_no_delete"],
  },
  [priceCatalogMigration]: {
    table: ["ds_price_catalog_versions", "ds_price_sync_receipts", "ds_price_sync_scopes"],
    trigger: ["ds_price_catalog_versions_immutable_update", "ds_price_catalog_versions_immutable_delete",
      "ds_price_sync_receipts_immutable_update", "ds_price_sync_receipts_immutable_delete",
      "ds_price_sync_scopes_immutable_update", "ds_price_sync_scopes_immutable_delete"],
  },
  [priceAuthoritiesMigration]: {
    table: ["ds_price_fx_checks"],
    index: ["ds_price_daily_receipts", "ds_price_manual_once", "ds_price_one_daily_fx", "ds_price_fx_first_fixing"],
    trigger: ["ds_price_fx_checks_immutable_update", "ds_price_fx_checks_immutable_delete"],
  },
  ["0069_ds_call_sales.sql"]: {
    table: ["ds_call_sales"],
    trigger: ["ds_call_sale_lock_immutable", "ds_call_sale_finished"],
  },
  ["0070_ds_consumer_quotes.sql"]: {
    table: ["ds_consumer_quotes"], index: ["ds_consumer_quotes_expiry"],
  },
  ["0077_ds_abuse_reports.sql"]: {
    table: ["ds_abuse_reports"], index: ["ds_abuse_reports_reporter_time", "ds_abuse_reports_queue"],
  },
  [walletLedgerMigration]: {
    table: ["ds_wallet_orders", "ds_wallet_order_reviews", "ds_wallet_merge_consent_events"],
    view: ["ds_wallet_owners", "ds_wallet_effective_holds", "ds_wallet_balances", "ds_wallet_nonchargeable_events",
      "ds_wallet_order_history"],
    index: ["ds_wallet_posting_source_idx", "ds_wallet_one_reversal", "ds_wallet_correction_evidence",
      "ds_wallet_orders_owner", "ds_wallet_receipt_evidence"],
    trigger: ["ds_wallet_finance_role_demoted", "ds_wallet_finance_grant_insert", "ds_wallet_finance_grant_update",
      "ds_wallet_merge_consent_audit", "ds_wallet_merge_consent_event_no_replace", "ds_wallet_merge_consent_event_no_update",
      "ds_wallet_merge_consent_event_no_delete", "ds_wallet_merge_consent_closed", "ds_wallet_merge_consent",
      "ds_wallet_merge_compensation", "ds_wallet_correction_source", "ds_wallet_order_insert", "ds_wallet_order_no_update",
      "ds_wallet_order_no_delete", "ds_wallet_order_review_once", "ds_wallet_review_no_update", "ds_wallet_review_no_delete",
      "ds_wallet_order_credit", "ds_wallet_receipt_review"],
  },
  [sponsoredGenerationMigration]: {
    table: ["ds_sponsored_generation_holds"],
    index: ["ds_sponsored_generation_budget"],
    trigger: ["ds_sponsored_generation_hold_insert", "ds_sponsored_generation_hold_transition",
      "ds_sponsored_generation_hold_delete", "ds_tool_charge_funding_immutable", "ds_sponsored_tool_no_paid_hold",
      "ds_sponsored_generation_no_paid_hold", "ds_sponsored_generation_marker_immutable", "ds_sponsored_wallet_hold_forbidden"],
  },
  [contextCompressionMigration]: {
    table: ["ds_context_compression_settings", "ds_context_summaries", "ds_context_branch_boundaries"],
    index: ["ds_context_summaries_branch_coverage", "ds_context_summaries_user"],
    trigger: ["ds_context_summary_branch_attempt_insert", "ds_context_summary_branch_attempt_delete",
      "ds_context_summary_branch_message_delete", "ds_context_summary_raw_message_change", "ds_context_summary_raw_attempt_change",
      "ds_context_summary_import_permission", "ds_context_summary_owner_change", "ds_context_summary_revoke",
      "ds_context_summary_closed", "ds_context_summary_merge"],
  },
  [roleMemoryMigration]: {
    table: ["ds_role_memories", "ds_role_memory_settings", "ds_role_memory_clear_tokens"],
    index: ["ds_roles_memory_owner", "ds_role_memories_owner", "ds_role_memories_source", "ds_role_memories_source_branch",
      "ds_role_memories_content"],
    trigger: ["ds_role_memory_revision_insert", "ds_role_memory_revision_update", "ds_role_memory_revision_delete",
      "ds_role_memory_clear_consumed", "ds_role_memory_role_status", "ds_role_memory_source_invalidated",
      "ds_role_memory_merge_privacy", "ds_role_memory_session_revoked", "ds_role_memory_session_removed",
      "ds_role_memory_account_closed"],
  },
  [profileMemoryMigration]: {
    table: ["ds_profile_memory_settings", "ds_profile_memories", "ds_profile_memory_clear_tokens", "ds_profile_memory_exclusions"],
    index: ["ds_profile_memory_active_content", "ds_profile_memory_active_owner", "ds_profile_memory_exclusions_expiry"],
    trigger: ["ds_profile_memory_revision_on_insert", "ds_profile_memory_revision_on_update", "ds_profile_memory_clear_consumed",
      "ds_profile_memory_merge_privacy", "ds_profile_memory_session_revoked", "ds_profile_memory_session_removed",
      "ds_profile_memory_account_closed"],
  },
  [largeChatFilesMigration]: {
    table: ["chat_file_uploads", "chat_file_upload_chunks", "chat_file_staging_maintenance_guard", "chat_file_parse_holds"],
    index: ["chat_file_uploads_user_window", "chat_file_uploads_conversation", "chat_file_uploads_cleanup",
      "chat_file_uploads_reservations", "chat_file_parse_holds_window"],
    trigger: ["chat_file_upload_owner", "chat_file_upload_cancel_on_purge", "chat_file_upload_merge_guard"],
  },
  [openAIBudgetMigration]: {
    table: ["ds_openai_price_versions", "ds_openai_budget_periods", "ds_openai_usage_reservations"],
    index: ["ds_openai_prices_latest", "ds_openai_budget_one_enabled", "ds_openai_usage_period_day", "ds_openai_usage_active"],
    trigger: ["ds_openai_price_immutable", "ds_openai_price_retain", "ds_openai_usage_preserve_quote", "ds_openai_usage_retain"],
  },
  [deepSeekImportMaintenanceMigration]: {
    table: ["ds_history_import_maintenance"],
    index: ["ds_history_import_chunks_object_key"],
  },
  [deepSeekOriginalsMigration]: {
    table: ["ds_history_originals", "ds_history_original_deletions", "ds_history_original_legacy_sizes"],
    index: ["ds_history_originals_conversation", "ds_history_originals_usage", "ds_history_originals_site_usage",
      "ds_history_originals_job", "ds_history_originals_cleanup", "ds_history_original_deletions_pending",
      "ds_history_original_legacy_owner", "ds_history_original_legacy_conversation"],
    trigger: ["ds_history_original_queue_replaced", "ds_history_original_queue_deleted", "ds_history_original_cancel_import",
      "ds_history_original_legacy_size_insert", "ds_history_original_legacy_size_update"],
  },
  [deepSeekImportJobsMigration]: {
    table: ["ds_history_import_jobs", "ds_history_import_chunks", "ds_history_import_items", "ds_history_import_attachments"],
    index: ["ds_history_import_jobs_owner", "ds_history_import_jobs_expiry", "ds_history_import_jobs_retention",
      "ds_history_import_items_pending", "ds_history_import_items_conversation", "ds_history_import_attachments_conversation"],
    trigger: ["ds_history_import_merge_lock"],
  },
  [rolesMigration]: {
    table: ["ds_roles", "ds_role_versions", "ds_default_roles", "ds_role_invalidations"],
    index: ["ds_roles_user_created", "ds_roles_user_status_created", "ds_roles_import_match",
      "ds_role_invalidations_owner", "conversations_role_owner", "chat_history_attempts_role_version"],
    trigger: ["ds_roles_snapshot_create", "ds_roles_revision_guard", "ds_roles_snapshot_update",
      "ds_role_versions_immutable", "ds_role_versions_retain", "ds_default_roles_insert_guard", "ds_default_roles_update_guard",
      "conversations_role_insert_guard", "conversations_custom_role_immutable", "chat_history_attempts_role_bind",
      "chat_history_attempts_role_immutable"],
  },
  [chatFilesMigration]: {
    table: ["chat_history_files", "chat_history_attempt_files", "chat_history_file_purge_intents"],
    index: ["chat_history_files_conversation", "chat_history_files_user_window", "chat_history_files_active_content",
      "chat_history_attempt_files_reference"],
    trigger: ["chat_history_attempt_files_authorize", "chat_history_files_purge_guard", "chat_history_files_restore_guard",
      "chat_history_files_merge_guard"],
  },
};

export async function migrationNames(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  assert.ok(entries.length > 0, "The migrations directory is empty");
  const names = entries.map((entry) => {
    assert.ok(entry.isFile(), `Migration must be a regular file: ${entry.name}`);
    assert.match(entry.name, /^\d{4}_[a-z][a-z0-9]*(?:_[a-z0-9]+)*\.sql$/, "Invalid migration filename");
    return entry.name;
  }).sort();

  assert.equal(names[0], initialMigration, "Missing deployed initial migration");
  for (const [index, name] of names.entries()) {
    const version = String(index + 1).padStart(4, "0");
    assert.equal(name.slice(0, 4), version, `Expected migration version ${version} before ${name} (gap or duplicate)`);
    const sql = (await readFile(join(directory, name), "utf8")).replaceAll("\r\n", "\n");
    assert.ok(sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|[\s;]/g, ""), `Empty migration: ${name}`);
    if (name === initialMigration) {
      const hash = createHash("sha256").update(sql).digest("hex");
      assert.equal(hash, deployedInitialHash, `Deployed migration ${name} was modified`);
    }
  }
  return names;
}

export async function rows(db, sql, ...bindings) {
  return (await db.prepare(sql).bind(...bindings).all()).results;
}

export async function migrationLedger(db, names) {
  const objects = await rows(db, "SELECT type, name FROM sqlite_schema");
  const objectKeys = new Set(objects.map(({ type, name }) => `${type}:${name}`));
  const ledger = objectKeys.has("table:d1_migrations")
    ? await rows(db, "SELECT id, name, applied_at FROM d1_migrations ORDER BY id")
    : [];

  for (const [index, row] of ledger.entries()) {
    assert.equal(row.id, index + 1, `Unexpected migration ledger ID for ${row.name}`);
    assert.ok(names.includes(row.name), `Missing migration file recorded in d1_migrations: ${row.name}`);
    assert.equal(row.name, names[index], "d1_migrations must match an ordered prefix of the migration files");
    assert.ok(row.applied_at, `Missing migration timestamp for ${row.name}`);
  }

  const applied = new Set(ledger.map(({ name }) => name));
  assert.equal(objectKeys.has("index:ds_price_one_current_receipt"),
    applied.has(priceCatalogMigration) && !applied.has(priceAuthoritiesMigration),
    "0054 permits a single automatic receipt until 0068 introduces same-day per-scope supplements");
  for (const [migration, objectsByType] of Object.entries(schemaObjects)) {
    for (const [type, objectNames] of Object.entries(objectsByType)) {
      for (const name of objectNames) {
        assert.equal(objectKeys.has(`${type}:${name}`), applied.has(migration),
          `Migration ledger and schema disagree on ${type} ${name} from ${migration}`);
      }
    }
  }
  for (const [migration, table, required] of addedColumns) {
    const columns = new Set((await rows(db, "SELECT name FROM pragma_table_info(?)", table)).map(({ name }) => name));
    for (const name of required) {
      assert.equal(columns.has(name), applied.has(migration),
        "Migration ledger and schema disagree on column " + table + "." + name + " from " + migration);
    }
  }
  if (applied.has("0072_ds_wallet_supplier_calls.sql")) {
    const [settlement] = await rows(db, "SELECT sql FROM sqlite_schema WHERE type='view' AND name='ds_wallet_calculated_calls'");
    assert.equal(settlement.sql.includes("'submitted_tts_v1'"), applied.has("0081_ds_tts_submitted_sale.sql"),
      "Migration ledger and wallet TTS sale evidence disagree");
    assert.equal(settlement.sql.includes("'standalone_web_v1'"), applied.has("0083_ds_standalone_web_receipts.sql"),
      "Migration ledger and standalone web sale evidence disagree");
  }
  if (applied.has(mergePreviewMigration)) {
    const [transition] = await rows(db, "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='ds_merge_preview_plan_transition'");
    const permitsStaleCancellation = transition.sql.includes("OLD.state = 'NEEDS_REAUTHENTICATION' AND NEW.state = 'CANCELLED'");
    assert.equal(permitsStaleCancellation, applied.has(mergePreviewCancellationMigration),
      "Migration ledger and merge preview cancellation transition disagree");
  }
  if (applied.has(modelRegistryMigration)) {
    const models = await rows(db, "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name IN "
      + "('ds_model_connections','ds_models','ds_generation_events')");
    const openAI = applied.has(openAIProviderMigration);
    for (const { name, sql } of models) {
      assert.equal(sql.includes("'openai'"), openAI, `Migration ledger and OpenAI provider support disagree in ${name}`);
      if (name === "ds_generation_events") {
        assert.equal(sql.includes("'openai-responses'"), openAI, "Migration ledger and OpenAI thinking protocol support disagree");
      }
    }
  }
  return ledger;
}
