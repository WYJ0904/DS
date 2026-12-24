import type { ChatFile } from "./ds-files";
import type { ChatWebEvidence, ChatWebMode } from "./ds-tools";

export const executionStatementVersion = "ds_account_merge_execute_v1";
export const financePurpose = "ds_finance_reconciliation_v1";
export const walletMergePurpose = "ds_wallet_ownership_v1";
export const executionStatement = "我确认按本页列出的保留账户、来源和配置选择执行合户。保留账户将获得源聊天和记忆的只读归档、会员保留结果以及经过独立授权的财务对账结果。原记录仍由原账户持有。待审核冲突会停止执行。合户执行后，撤销需要完成两边的补偿步骤。";

export type MergeState = "PREPARED" | "AUTHORIZATION_VERIFIED" | "APPLYING" | "VERIFYING" | "COMMITTED"
  | "FAILED_RECOVERABLE" | "NEEDS_RECONCILIATION" | "COMPENSATING" | "COMPENSATED" | "CANCELLED";

export interface ArchiveSummary {
  conversation: number;
  message: number;
  profile: number;
  role: number;
  conversation_memory: number;
  branch?: number;
  branch_message?: number;
  attempt?: number;
  branch_attempt?: number;
  role_definition?: number;
  role_version?: number;
  role_default?: number;
}

export interface FinanceConflict {
  id: string;
  kind: string;
  state: "NEEDS_REVIEW" | "REVIEWED";
  blocking: 0 | 1;
  suggestion: "KEEP_DISTINCT_OR_STOP";
  decision: "KEEP_DISTINCT" | null;
  reviewedAt: number | null;
}

export interface AerisMergeReceipt {
  state: "REGISTERED" | "STAGED" | "COMMITTED" | "COMPENSATED";
  digest: string | null;
  finance: { originals: number; active: number; distinct: number; duplicates: number; archived: number } | null;
  membership: { originalGrants: number; archived: number; coverage: { code: string; expiresAt: string | null }[] } | null;
  conflicts: FinanceConflict[];
  allConsented?: boolean;
}

export interface MergeView {
  id: string;
  version: string;
  previewId: string;
  state: MergeState;
  reason: string | null;
  target: string;
  sources: string[];
  config: string;
  initiatedByYou: boolean;
  retainedByYou: boolean;
  compensationIsCancellation: boolean;
  challenge: { id: string; expiresAt: number; accepted: boolean } | null;
  archive: ArchiveSummary | null;
  aeris: AerisMergeReceipt | null;
  audit: { state: MergeState; reason: string | null; occurredAt: number }[];
}

export interface MergeStatus {
  userId: string;
  context: string;
  jobs: MergeView[];
}

export interface MergeHistoryItem {
  originalId: string;
  conversationId: string | null;
  roleKey: string | null;
  kind: keyof ArchiveSummary;
  source: string;
  text: string | null;
  length: number;
}

export interface MergeHistoryText {
  text: string;
  length: number;
  web?: ChatWebEvidence;
  webMode?: Exclude<ChatWebMode, "off">;
  webContextOmitted?: boolean;
  files?: ChatFile[];
  roleRef?: string;
  roleVersion?: number;
}
