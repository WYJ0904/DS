import firstPolicy from "../docs/privacy/2026-11-23.md?raw";
import voicePolicy from "../docs/privacy/2026-11-23-v2.md?raw";
import openAiPolicy from "../docs/privacy/2026-11-24.md?raw";
import profileMemoryPolicy from "../docs/privacy/2026-11-24-v2.md?raw";
import roleMemoryPolicy from "../docs/privacy/2026-11-25.md?raw";
import pricingPolicy from "../docs/privacy/2026-11-26.md?raw";
import unifiedToolsPolicy from "../docs/privacy/2026-11-27.md?raw";
import fundedPreparationPolicy from "../docs/privacy/2026-11-28.md?raw";
import sponsoredPreparationPolicy from "../docs/privacy/2026-11-28-v2.md?raw";
import previousPolicy from "../docs/privacy/2026-11-28-v3.md?raw";
import walletPolicy from "../docs/privacy/2026-12-01.md?raw";
import erasurePolicy from "../docs/privacy/2026-12-02.md?raw";
import supplierPolicy from "../docs/privacy/2026-12-03.md?raw";
import task35PrivacyPolicy from "../docs/privacy/2026-12-05.md?raw";
import currentPolicy from "../docs/privacy/2026-12-10.md?raw";
import { productionVoiceConsentVersion } from "../server/contracts/ds-voice";
import { Markdown } from "./Markdown";

export const dsPrivacyFirstVersion = "2026-11-23";
const currentPrivacyVersion = "2026-12-10";
export const dsPrivacyPath = "/privacy";
export const dsCommercialPrivacyPath = dsPrivacyPath + "/" + currentPrivacyVersion;
const archivedPolicies = new Map([
  [dsPrivacyPath + "/" + dsPrivacyFirstVersion, firstPolicy],
  [dsPrivacyPath + "/" + productionVoiceConsentVersion, voicePolicy],
  [dsPrivacyPath + "/2026-11-24", openAiPolicy],
  [dsPrivacyPath + "/2026-11-24-v2", profileMemoryPolicy],
  [dsPrivacyPath + "/2026-11-25", roleMemoryPolicy],
  [dsPrivacyPath + "/2026-11-26", pricingPolicy],
  [dsPrivacyPath + "/2026-11-27", unifiedToolsPolicy],
  [dsPrivacyPath + "/2026-11-28", fundedPreparationPolicy],
  [dsPrivacyPath + "/2026-11-28-v2", sponsoredPreparationPolicy],
  [dsPrivacyPath + "/2026-11-28-v3", previousPolicy],
  [dsPrivacyPath + "/2026-12-01", walletPolicy],
  [dsPrivacyPath + "/2026-12-02", erasurePolicy],
  [dsPrivacyPath + "/2026-12-03", supplierPolicy],
  [dsPrivacyPath + "/2026-12-05", task35PrivacyPolicy],
  [dsCommercialPrivacyPath, currentPolicy],
]);
export const dsPrivacyArchivePaths = [...archivedPolicies.keys()];
const archivesWithPricingCorrection = new Set([dsPrivacyPath + "/2026-11-24-v2", dsPrivacyPath + "/2026-11-25"]);

export function DsPrivacyPolicy({ path }: { path: string }) {
  const policy = archivedPolicies.get(path) ?? currentPolicy;
  const policyBody = policy.replace(/^# DS 隐私政策\r?\n+/, "").replace(/^#{2,3} /gm, heading => heading.slice(1));
  return <article className="ds-privacy-policy" aria-label="DS 隐私政策正文">
    {archivesWithPricingCorrection.has(path) ? <p>此版本的公开副本已更新未来独立任务的收费说明。独立付费任务及完整价目表暂未开放。</p> : null}
    <Markdown content={policyBody} />
    <nav aria-label="隐私政策版本及联系">
      {path !== dsPrivacyPath ? <><a href={dsPrivacyPath}>查看当前隐私政策</a>{" · "}</> : null}
      {policy === currentPolicy || policy === task35PrivacyPolicy || policy === supplierPolicy || policy === erasurePolicy || policy === walletPolicy || policy === previousPolicy || policy === sponsoredPreparationPolicy || policy === fundedPreparationPolicy
        ? <><a href="/pricing">DS 价目表</a>{" · "}</> : null}
      {dsPrivacyArchivePaths.filter(archive => archive !== path).map(archive => (
        <span key={archive}><a href={archive}>查看固定版本 {archive.slice(dsPrivacyPath.length + 1)}</a>{" · "}</span>
      ))}
      <a href="mailto:support@thewyj.uk">联系 DS 支持</a>
    </nav>
  </article>;
}
