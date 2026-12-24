import type { AerisAdapter } from "../auth/native-aeris";
import { activeDsActor } from "../auth/store";
import { digest, isOpaqueToken, unixTime } from "../auth/tokens";
import type { MergePreviewAccount, MergePreviewField, PreviewEvidence } from "../contracts/ds-merge-preview";
import { verifiedOwnershipSources } from "../ds-ownership/snapshot";
import { isLiveProof, readProofs, type OwnershipActor } from "../ds-ownership/store";
import { maxSources, statementVersion, type PlanChoice, type PlanEvidence } from "./store";

const currentKey = "current";
type Role = MergePreviewAccount["role"];

interface AerisAccount {
  subject: string;
  username: string;
  registeredAt: string;
  role: Role;
  securityEmailVerified: boolean;
  membership: { state: "VERIFIED" | "NEEDS_REVIEW"; label: string | null; expiresAt: string | null; entitlements: string[] };
}

interface DsAccount {
  subject: string;
  userId: string | null;
  state: string | null;
  createdAt: string | null;
  emailVerified: number;
  declaredAdult: number | null;
  termsVersion: string | null;
  conversations: number;
  messages: number;
  memories: number;
}

interface PreviewCandidate {
  public: MergePreviewAccount;
  subject: string;
  proofId: string | null;
}

export interface PreviewCandidates {
  candidates: PreviewCandidate[];
  reauthenticationRequired: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Aeris preview response");
  return value as Record<string, unknown>;
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\r\n]/.test(value);
}

function parseAccount(value: unknown): AerisAccount {
  const data = asRecord(value);
  const { subject, username, registeredAt, role, securityEmailVerified } = data;
  const { state, label, expiresAt, entitlements } = asRecord(data.membership);
  if (!boundedText(subject, 128) || !/^[A-Za-z0-9._:-]+$/.test(subject) || !boundedText(username, 40)
    || typeof registeredAt !== "string" || registeredAt.length > 64
    || (role !== "user" && role !== "admin" && role !== "super_admin") || typeof securityEmailVerified !== "boolean"
    || (state !== "VERIFIED" && state !== "NEEDS_REVIEW")
    || (state === "VERIFIED" && !boundedText(label, 160))
    || (state === "NEEDS_REVIEW" && label !== null)
    || (expiresAt !== null && !boundedText(expiresAt, 64))
    || !Array.isArray(entitlements) || entitlements.length > 60 || !entitlements.every(item => boundedText(item, 80))
    || (state === "NEEDS_REVIEW" && (entitlements.length !== 0 || expiresAt !== null))) throw new Error("Invalid Aeris account projection");
  return { subject, username, registeredAt, role, securityEmailVerified,
    membership: { state, label: label as string | null, expiresAt, entitlements: [...entitlements].sort() } };
}

async function projectAeris(adapter: AerisAdapter, actor: OwnershipActor, refs: Map<string, string>) {
  const refIds = [...refs.keys()];
  const batches = Array.from({ length: Math.max(1, Math.ceil(refIds.length / maxSources)) }, (_, index) =>
    refIds.slice(index * maxSources, (index + 1) * maxSources));
  let current: AerisAccount | undefined;
  const sources = new Map<string, AerisAccount>();
  for (const batch of batches) {
    const { status, data } = await adapter.call("merge_preview_accounts", { refs: batch }, { grant: actor.grantId });
    if (status !== 200 || !Array.isArray(data.sources) || data.sources.length > batch.length) throw new Error("Invalid Aeris projection");
    const account = parseAccount(data.actor);
    if (account.subject !== actor.subject || (current && JSON.stringify(current) !== JSON.stringify(account))) {
      throw new Error("Aeris actor state changed");
    }
    current = account;
    for (const item of data.sources) {
      const { proofId } = asRecord(item);
      const target = parseAccount(item);
      if (!isOpaqueToken(proofId) || !batch.includes(proofId) || refs.get(proofId) !== target.subject
        || target.subject === actor.subject || sources.has(proofId)) throw new Error("Wrong Aeris proof binding");
      sources.set(proofId, target);
    }
  }
  if (!current) throw new Error("Missing current Aeris account");
  return { current, sources };
}

async function projectDs(db: D1Database, actor: OwnershipActor, subjects: string[]) {
  const result = await db.prepare(`SELECT candidate.value AS subject,u.id AS userId,u.status AS state,u.created_at AS createdAt,
      CASE WHEN nullif(trim(u.verified_email),'') IS NOT NULL AND nullif(u.email_verified_at,'') IS NOT NULL THEN 1 ELSE 0 END AS emailVerified,
      a.declared_18_or_older AS declaredAdult, a.terms_version AS termsVersion,
      (SELECT count(*) FROM conversations WHERE user_id=u.id) AS conversations,
      (SELECT count(*) FROM chat_messages m JOIN conversations v ON v.id=m.conversation_id WHERE v.user_id=u.id) AS messages,
      (SELECT count(*) FROM memory_entries WHERE user_id=u.id) AS memories
    FROM json_each(?5) candidate
    LEFT JOIN aeris_identities i ON i.issuer=?4 AND i.subject=candidate.value
    LEFT JOIN users u ON u.id=i.user_id
    LEFT JOIN ds_age_attestation a ON a.user_id=u.id AND a.revoked_at IS NULL
    WHERE ${activeDsActor}`).bind(actor.tokenDigest, unixTime(), actor.userId, actor.issuer, JSON.stringify(subjects)).all<DsAccount>();
  return new Map(result.results.map(item => [item.subject, item]));
}

const field = (key: string, state: PreviewEvidence, authority: string, value: string | null = null): MergePreviewField =>
  ({ key, state, authority, value });
const verified = (key: string, authority: string, value: string) => field(key, "VERIFIED", authority, value);
const absent = (key: string, authority: string) => field(key, "NOT_AVAILABLE", authority);
const verifiedFlag = (value: boolean) => value ? "已验证" : "未验证";
const dsStates: Record<string, string> = { pending: "待完成准入", active: "已注册", suspended: "已停用" };
const roleNames: Record<Role, string> = { user: "普通用户", admin: "管理员", super_admin: "超级管理员" };
const entitlements: Record<string, string> = {
  tools_access: "工具访问", finance_access: "财务模块访问", all_features_access: "完整功能访问",
  notification_archive_access: "通知归档访问", language_english_access: "英语学习", language_japanese_access: "日语学习",
};

function summarizeMembership(data: AerisAccount["membership"]) {
  if (data.state !== "VERIFIED") return null;
  const rights = data.entitlements.map(value => entitlements[value] ?? value);
  return [data.label, data.expiresAt && "到期 " + data.expiresAt, ...rights].filter(Boolean).join(" · ");
}

function previewAccount(key: string, proofExpiresAt: number | null, aeris: AerisAccount, local: DsAccount): MergePreviewAccount {
  return {
    key, username: aeris.username, current: key === currentKey, proofExpiresAt, role: aeris.role,
    fields: [
      field("registration", aeris.registeredAt ? "VERIFIED" : "NEEDS_REVIEW", "Aeris Task 12 · 账户资料",
        aeris.registeredAt || null),
      verified("dsProfile", "DS 账户与 Aeris 身份映射", local.userId ? dsStates[local.state ?? ""] ?? "已注册" : "未建立 DS 账户"),
      verified("aerisEmail", "Aeris Task 27 · 安全邮箱", verifiedFlag(aeris.securityEmailVerified)),
      local.userId ? verified("dsEmail", "DS Task 06 · 邮箱验证", verifiedFlag(local.emailVerified === 1))
        : absent("dsEmail", "DS Task 06 · 当前身份没有 DS 账户"),
      local.userId ? verified("age", "DS 年龄声明记录", local.declaredAdult === 1 ? "已声明年满 18 岁" : "未提交有效年龄声明")
        : absent("age", "DS 年龄声明记录"),
      local.userId ? verified("terms", "DS 条款确认记录", local.termsVersion ?? "未提交有效条款确认")
        : absent("terms", "DS 条款确认记录"),
      field("aerisMembership", aeris.membership.state, "Aeris Task 13 · 当前生效权益", summarizeMembership(aeris.membership)),
      absent("dsMembership", "DS 会员账本尚未上线"),
      local.userId ? verified("history", "DS 聊天存储 · 原账户归属", `${local.conversations} 个会话，${local.messages} 条消息`)
        : absent("history", "DS 聊天存储 · 当前身份没有 DS 账户"),
      local.userId ? verified("memory", "DS 记忆存储 · 原账户归属", `${local.memories} 条记录`)
        : absent("memory", "DS 记忆存储 · 当前身份没有 DS 账户"),
      absent("configuration", "DS 服务端配置版本尚未上线"),
      absent("freeQuestions", "DS 免费提问计量尚未上线"),
      absent("freeTokens", "DS 免费 Token 计量尚未上线"),
      absent("paidCredits", "充值流水仅在本人钱包或获得钱包授权的合户中可见"),
      absent("giftedCredits", "DS 赠送点数账本尚未上线"),
      absent("refundableAmount", "退款金额需按原始流水核验"),
      field("role", aeris.role === "user" ? "VERIFIED" : "NEEDS_REVIEW", "Aeris 账户角色及管理员权限分配", roleNames[aeris.role]),
      field("finance", "NEEDS_REVIEW", "Aeris Task 16 · 账户级财务读取授权待核验"),
      field("financeConflicts", "NEEDS_REVIEW", "财务交易身份、来源链与人工冲突检查待核验"),
    ],
  };
}

export async function readCandidates(
  db: D1Database, adapter: AerisAdapter, actor: OwnershipActor, context: string,
): Promise<PreviewCandidates> {
  const ownership = await verifiedOwnershipSources(db, adapter, actor.tokenDigest);
  const refs = new Map(ownership.map(proof => [proof.proofId, proof.subject]));
  const aeris = await projectAeris(adapter, actor, refs);
  const history = await readProofs(db, actor);
  const now = unixTime();
  const trusted = history.filter(proof => aeris.sources.has(proof.id) && isLiveProof(proof, now));
  const local = await projectDs(db, actor, [actor.subject, ...trusted.map(proof => proof.targetSubject)]);
  const own = local.get(actor.subject);
  if (!own || own.userId !== actor.userId) throw new Error("DS actor changed during projection");
  const candidates: PreviewCandidate[] = [{ public: previewAccount(currentKey, null, aeris.current, own), subject: actor.subject, proofId: null }];
  const users = new Set([actor.userId]);
  const subjects = new Set([actor.subject]);
  for (const proof of trusted) {
    const account = aeris.sources.get(proof.id);
    const ds = local.get(proof.targetSubject);
    if (!account || !ds || ds.state === "suspended" || subjects.has(account.subject) || (ds.userId && users.has(ds.userId))) continue;
    const key = await digest(JSON.stringify(["ds-merge-preview-source-v1", context, proof.id]));
    candidates.push({ public: previewAccount(key, proof.expiresAt, account, ds), subject: account.subject, proofId: proof.id });
    subjects.add(account.subject);
    if (ds.userId) users.add(ds.userId);
  }
  return { candidates, reauthenticationRequired: history.some(proof => !subjects.has(proof.targetSubject)) };
}

export async function collectEvidence(actor: OwnershipActor, candidateState: PreviewCandidates, choice: PlanChoice): Promise<PlanEvidence | null> {
  const sourceAccountKeys = [...choice.sourceAccountKeys].sort();
  if (!sourceAccountKeys.length || sourceAccountKeys.length > maxSources
    || new Set(sourceAccountKeys).size !== sourceAccountKeys.length || sourceAccountKeys.includes(currentKey)) return null;
  const keys = new Set([currentKey, ...sourceAccountKeys]);
  if (!keys.has(choice.keepAccountKey) || !keys.has(choice.configAccountKey)) return null;
  const accounts = new Map(candidateState.candidates.map(account => [account.public.key, account]));
  const selected = [...keys].flatMap(key => accounts.get(key) ?? []);
  if (selected.length !== keys.size) return null;

  const proofRefs = selected.flatMap(account => account.proofId ?? []);
  if (proofRefs.length !== sourceAccountKeys.length) return null;
  const expiresAt = Math.min(actor.expiresAt, ...selected.flatMap(account => account.public.proofExpiresAt ?? []));
  const privilegeBlock = selected.some(account => account.public.role !== "user");
  const risks = [
    ...(privilegeBlock ? ["PRIVILEGED_ACCOUNT_REVIEW"] : []),
    "AERIS_FINANCE_NOT_VERIFIED",
    "CONFIGURATION_VERSION_NOT_AVAILABLE",
  ];
  const snapshotVersion = await digest(JSON.stringify([
    statementVersion, actor.issuer, actor.userId, actor.tokenDigest, actor.grantId,
    sourceAccountKeys, choice.keepAccountKey, choice.configAccountKey, selected, risks,
  ]));
  return { ...choice, sourceAccountKeys, proofRefs, snapshotVersion, privilegeBlock, expiresAt, risks };
}
