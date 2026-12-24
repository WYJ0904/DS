import { useState } from "react";
import { Button } from "./deepseek-ui/Button";
import { financePurpose, walletMergePurpose, type AerisMergeReceipt } from "../server/contracts/ds-account-merge";

export type MergeSubmit = <T>(op: string, body: Record<string, unknown>) => Promise<T>;
export const conflictLabels: Record<string, string> = {
  AUTHORITY_MISMATCH: "交易来源证据不一致", CURRENCY_UNVERIFIED: "币种精度待核验",
  SOURCE_PENDING: "原账本记录待核验", REFUND_LINK_UNVERIFIED: "退款原交易待核验", REFUND_AMOUNT_MISMATCH: "退款金额待核验",
  UNVERIFIED_SHARED_REFERENCE: "存在相同的待核验交易引用", POSSIBLE_DUPLICATE_OR_TRANSFER: "疑似重复、转账或导入冲突",
};
interface Consent {
  id: string; version: string; keep: string; subject: string; state: AerisMergeReceipt["state"]; expiresAt: number | null;
  walletAvailable?: boolean;
  walletConsent?: { active: boolean; expiresAt: number | null } | null;
}
type ReviewItem = AerisMergeReceipt["conflicts"][number] & {
  evidenceDigest: string; originalRefs: string; evidence?: { id: string; amount: string; currency: string; exponent: number | null }[];
};

function deadline(expiresAt: number, active = expiresAt * 1000 > Date.now()) {
  const date = new Date(expiresAt * 1000).toLocaleString("zh-CN");
  return active ? `有效至 ${date}` : `已于 ${date} 到期`;
}

export function DsMergeFinance({ submit, busy }: { submit: MergeSubmit; busy: boolean }) {
  const [id, setId] = useState("");
  const [consent, setConsent] = useState<Consent | null>(null);
  const [includeWallet, setIncludeWallet] = useState(false);
  const [review, setReview] = useState<ReviewItem[] | null>(null);
  const [notice, setNotice] = useState("");
  const walletExpiry = consent?.walletConsent?.expiresAt;
  const sameExpiry = consent?.state !== "COMMITTED" && walletExpiry && walletExpiry === consent?.expiresAt;
  const openReview = () => submit<{ conflicts: ReviewItem[] }>("review-list", { id }).then(result => setReview(result.conflicts));

  return <details className="ds-merge-account">
    <summary>财务授权与审核</summary>
    <form className="account-form" onSubmit={event => {
      event.preventDefault();
      void submit<Consent>("finance-scope", { id }).then(scope => {
        setConsent(scope);
        setIncludeWallet(scope.walletConsent?.active === true);
      }).catch(() => {});
    }}>
      <div className="account-field">
        <label htmlFor="merge-finance-id">合户编号</label>
        <input id="merge-finance-id" value={id} minLength={43} maxLength={43} required disabled={busy}
          onChange={event => { setId(event.currentTarget.value.trim()); setConsent(null); setReview(null); setNotice(""); }} />
      </div>
      <div className="account-actions">
        <Button type="submit" disabled={busy}>查看我的财务授权</Button>
        <Button type="button" variant="outlined" disabled={busy || id.length !== 43}
          onClick={() => void openReview().catch(() => {})}>打开审核清单</Button>
      </div>
    </form>
    {consent && <div>
      <p>当前账户 <bdi>{consent.subject}</bdi> · 保留账户 <bdi>{consent.keep}</bdi></p>
      {consent.state !== "COMMITTED" && <form className="account-form" key={consent.id} onSubmit={event => {
        event.preventDefault();
        const wallet = new FormData(event.currentTarget).has("wallet");
        void submit<Pick<Consent, "expiresAt" | "walletConsent">>("finance-consent", {
          id: consent.id, version: consent.version, purpose: financePurpose, accepted: true,
          ...(wallet ? { walletPurpose: walletMergePurpose } : {}),
        }).then(result => {
          setConsent({ ...consent, expiresAt: result.expiresAt, walletConsent: result.walletConsent });
          setIncludeWallet(result.walletConsent?.active === true);
          setNotice("授权已更新。");
        }).catch(() => {});
      }}>
        <label><input type="checkbox" required /> 同意 Aeris 读取我的原交易、币种精度和关联凭证，用于本次对账和冲突审核。原账本仍归我所有。</label>
        {consent.walletAvailable && consent.subject !== consent.keep && <>
          <label><input type="checkbox" name="wallet" checked={includeWallet}
            onChange={event => setIncludeWallet(event.currentTarget.checked)} /> 允许保留账户在合户后查看我的 DS 钱包流水、使用可用余额。未结预留继续冻结。</label>
          {walletExpiry && !sameExpiry && <p>DS 钱包授权{deadline(walletExpiry, consent.walletConsent?.active)}</p>}
        </>}
        <Button type="submit" disabled={busy}>{consent.expiresAt || walletExpiry ? "更新授权" : "确认授权"}</Button>
      </form>}
      {consent.state === "COMMITTED" && consent.walletConsent?.expiresAt && consent.subject !== consent.keep
        ? <p>DS 钱包合户确认期限为 {new Date(consent.walletConsent.expiresAt * 1000).toLocaleString("zh-CN")}。撤销合户可解除钱包共享。</p> : null}
      {consent.expiresAt && <div>
        <p>{sameExpiry ? "Aeris 对账与 DS 钱包授权" : "Aeris 对账授权"}{deadline(consent.expiresAt)}</p>
        <Button type="button" variant="outlined" disabled={busy} onClick={() => {
          void submit("finance-withdraw", { id: consent.id }).then(() => {
            setConsent({ ...consent, expiresAt: null, walletConsent: consent.state === "COMMITTED" ? consent.walletConsent : null });
            setIncludeWallet(false);
            setNotice(consent.state === "COMMITTED" ? "已撤回 Aeris 对账授权。" : "已撤回本次财务授权。");
          }).catch(() => {});
        }}>{consent.state === "COMMITTED" ? "撤回 Aeris 对账授权" : "撤回财务授权"}</Button>
      </div>}
    </div>}
    {review && <section>
      <h3>财务冲突审核</h3>
      {review.length === 0 && <p>当前没有冲突。</p>}
      {review.map(item => <section className="ds-merge-account" key={item.id}>
        <h4>{conflictLabels[item.kind] ?? item.kind}</h4>
        <p>原记录 <bdi>{item.originalRefs}</bdi></p>
        {item.evidence?.map(line => <p key={line.id}><bdi>{line.id}</bdi> · {line.currency} · 最小单位 {line.amount} · 精度 {line.exponent ?? "待核验"}</p>)}
        <p>证据摘要 <code>{item.evidenceDigest}</code></p>
        {item.state === "REVIEWED" ? <p>已批准分别保留。</p> : <form className="account-form" onSubmit={event => {
          event.preventDefault();
          const reason = new FormData(event.currentTarget).get("reason");
          void submit("review", { id, conflict: item.id, decision: "KEEP_DISTINCT", reason }).then(openReview).catch(() => {});
        }}>
          <div className="account-field">
            <label htmlFor={"reason-" + item.id}>审核依据</label>
            <input id={"reason-" + item.id} name="reason" required minLength={8} maxLength={240} />
          </div>
          <Button disabled={busy} type="submit">批准分别保留原交易</Button>
        </form>}
      </section>)}
    </section>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
