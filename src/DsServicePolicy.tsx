import terms from "../docs/task38/USER_TERMS.md?raw";
import paymentTerms from "../docs/task38/PAYMENT_TERMS.md?raw";
import { commercialPaymentTermsPath, commercialTermsPath } from "../server/contracts/ds-eligibility";
import { dsCommercialPrivacyPath } from "./DsPrivacyPolicy";
import { Markdown } from "./Markdown";

export function DsServicePolicy({ payment }: { payment: boolean }) {
  const source = payment ? paymentTerms : terms;
  return <article className="ds-privacy-policy">
    <Markdown content={source.replace(/^# [^\r\n]+\r?\n+/, "")} />
    <nav aria-label="相关协议">
      <a href={payment ? commercialTermsPath : commercialPaymentTermsPath}>{payment ? "用户服务协议" : "付款条款"}</a>
      {" · "}<a href={dsCommercialPrivacyPath}>隐私政策</a>
      {" · "}<a href="/licenses/ds-attribution.html">开源致谢</a>
    </nav>
  </article>;
}
