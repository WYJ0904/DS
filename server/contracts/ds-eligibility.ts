import type { MergeState } from "./ds-account-merge";

export const eligibilityTerms = {
  version: "ds-preview-2026-11-v1",
  text: "本服务仅开放隔离预览环境中的账户与准入验证。请仅使用测试账户及合成资料，勿提交真实资金、支付凭证或个人敏感信息。聊天、免费额度和充值尚未开放。年龄由本人声明。",
} as const;

export const formalEligibilityTerms = {
  version: "ds-terms-2026-11-v1",
  text: "使用 DS 账户须已年满 18 周岁，年龄由本人声明。Aeris 提供身份登录及安全管理。请仅使用你有权控制的账户和邮箱，妥善保管密码、验证码和恢复码。DS 独立验证你提交的邮箱，每个标准化邮箱至多对应一份有效 DS 准入资格。因账户安全、滥用或违反条款，DS 可以暂停或封禁账户。账户支持邮箱为 support@thewyj.uk。",
} as const;

export const commercialEligibilityTerms = {
  version: "ds-terms-2026-12-v2",
  text: "DS 服务面向已年满 18 周岁的用户。免费 Flash 聊天及其联网由平台补贴。其他付费功能在余额和总预算足够时从钱包结算。自动记忆和上下文压缩等适用服务默认开启，您可在设置中关闭。",
} as const;

export const commercialTermsPath = "/terms/ds-terms-2026-12-v2";
export const commercialPaymentTermsPath = "/payment-terms/ds-terms-2026-12-v2";

export type EligibilityTerms = typeof eligibilityTerms | typeof formalEligibilityTerms | typeof commercialEligibilityTerms;

export type EligibilityReason = "EMAIL_UNVERIFIED" | "AGE_DECLARATION_REQUIRED" | "TERMS_REQUIRED"
  | "DUPLICATE_EMAIL" | "MERGE_REVALIDATION_REQUIRED" | "PRIVILEGED_REVIEW_REQUIRED" | "MERGED_SOURCE"
  | "SECURITY_REVALIDATION_REQUIRED" | "CLAIM_REQUIRED";

export interface EligibilityStatus {
  userId: string;
  context: string;
  status: "READY" | "ACTION_REQUIRED" | "BLOCKED";
  reasons: EligibilityReason[];
  emailVerified: boolean;
  aerisEmailAvailable?: boolean;
  declared18OrOlder: boolean;
  acceptedTermsVersion: string | null;
  terms: EligibilityTerms;
  ownershipAvailable?: boolean;
  merge: {
    id: string;
    version: string;
    status: MergeState;
    role: "retained" | "source";
    keepUsername?: string;
  } | null;
}

// Internal handoff to a future authority that owns quota and wallet writes.
export const dsUsagePolicy = {
  version: "ds_usage_eligibility_v1",
  monthlyFree: { questions: 5, billedTokens: 1_000_000, modelTier: "lowest", thinkingTier: "lowest" },
} as const;

export interface DsUsageQualification {
  policy: typeof dsUsagePolicy;
  userKey: string;
  emailKey: string;
  sourceUserKeys: string[];
  relatedEmailKeys: string[];
  merges: { id: string; version: string }[];
}
