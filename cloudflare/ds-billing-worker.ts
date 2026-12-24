import { suppliers, type BillingEnvironment } from "../server/ds-billing/common";
import { refreshBilling } from "../server/ds-billing/service";
import { apiJson } from "../server/http";
import { dsPricingCron } from "../server/ds-pricing/sync";
import { scheduledJobPaused, type RuntimeSwitchEnvironment } from "../server/ds-security/switches";
import { deliverInviteRefunds, type InviteEnvironment } from "../server/ds-wallet/invite-refunds";
import { reconcileWalletErasureCloseouts } from "../server/ds-wallet/store";

// This Worker has no public trigger. Only the authenticated Pages admin route owns its service binding.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const provider = suppliers.find(p => url.pathname === "/refresh/" + p);
    if (!provider || url.origin !== "https://billing.internal" || request.method !== "POST") return apiJson({ error: "NOT_FOUND" }, 404);
    return apiJson(await refreshBilling(env, provider, "manual"));
  },
  async scheduled(event, env, context) {
    if (event.cron !== dsPricingCron || scheduledJobPaused(env, "billing")) return;
    await reconcileWalletErasureCloseouts(env.DB).catch(() => console.error("DS_WALLET_ERASURE_CLOSEOUT_RETRY"));
    if (env.DS_INVITE_EVENTS_ENABLED === "true") {
      context.waitUntil(deliverInviteRefunds(env.DB, env).catch(() => console.warn("DS_INVITE_REFUND_RETRY")));
    }
    for (const provider of suppliers) {
      const result = await refreshBilling(env, provider, "scheduled").catch(() => ({
        id: undefined, status: "failed", errorCode: "SYNC_UNAVAILABLE",
      }));
      const report = { event: "ds_supplier_billing_scheduled", provider, scheduledTime: event.scheduledTime,
        syncId: result.id, status: result.status, errorCode: result.errorCode };
      if (result.status === "failed" || result.status === "unconfigured") console.error(JSON.stringify(report));
      else console.info(JSON.stringify(report));
    }
  },
} satisfies ExportedHandler<BillingEnvironment & RuntimeSwitchEnvironment & InviteEnvironment>;
