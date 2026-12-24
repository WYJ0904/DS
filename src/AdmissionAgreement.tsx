import { commercialPaymentTermsPath, commercialTermsPath } from "../server/contracts/ds-eligibility";
import { dsCommercialPrivacyPath } from "./DsPrivacyPolicy";

export function AdmissionAgreement({ aeris = false }: { aeris?: boolean }) {
  return <label className="admission-agreement">
    <input name="terms_accepted" type="checkbox" required />
    <span>我确认已年满 18 周岁，并同意
      <a href={commercialTermsPath} target="_blank" rel="noopener">《用户服务协议》</a>
      <a href={dsCommercialPrivacyPath} target="_blank" rel="noopener">《隐私政策》</a>
      <a href={commercialPaymentTermsPath} target="_blank" rel="noopener">《付款条款》</a>
      {aeris ? "及下列 Aeris 账户政策。" : "及其中的计费和数据处理规则。"}
    </span>
  </label>;
}
