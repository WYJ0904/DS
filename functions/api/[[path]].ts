import { acceptsFormalRequest } from "../../server/auth/native-aeris";
import { authRoute } from "../../server/auth/native-routes";
import { chatCancelRoute, chatFilesRoute, chatModelsRoute, chatRoute } from "../../server/ds-chat/routes";
import { businessRoute } from "../../server/ds-business/routes";
import { adminRoute } from "../../server/ds-admin/routes";
import { billingRoute } from "../../server/ds-admin/billing";
import { modelAdminRoute } from "../../server/ds-models/routes";
import { dsEmailRoute } from "../../server/ds-email/routes";
import { dsMergePreviewRoute } from "../../server/ds-merge-preview/routes";
import { dsAccountMergeRoute } from "../../server/ds-account-merge/routes";
import { eligibilityRoute } from "../../server/ds-eligibility/routes";
import { requireCommercialAdmission } from "../../server/ds-eligibility/admission";
import { dsOwnershipReviewRoute } from "../../server/ds-ownership/review-routes";
import { dsOwnershipRoute } from "../../server/ds-ownership/routes";
import { rolesRoute } from "../../server/ds-roles/routes";
import { roleInheritancePath } from "../../server/contracts/ds-role-inheritance";
import { roleInheritanceRoute } from "../../server/ds-role-inheritance/routes";
import { profileMemoryRoute, type ProfileMemoryEnvironment } from "../../server/ds-memory/routes";
import { chatMemoryRoute } from "../../server/ds-memory/chat";
import { memoryAutomationPath } from "../../server/contracts/ds-memory-automation";
import { intelligentMemoryRoute } from "../../server/ds-intelligent-memory/routes";
import { contextCompressionPath } from "../../server/contracts/ds-context";
import { contextCompressionRoute, type ContextCompressionEnvironment } from "../../server/ds-context/routes";
import type { MemoryRuntimeEnvironment } from "../../server/ds-intelligent-memory/automation";
import { roleMemoryRoute, type RoleMemoryEnvironment } from "../../server/ds-role-memory/routes";
import { conversationMemoryRoute, type ConversationMemoryEnvironment } from "../../server/ds-conversation-memory/routes";
import { historyRoute } from "../../server/ds-history/routes";
import { historyRetrievalRoute } from "../../server/ds-history-retrieval/routes";
import type { HistoryRetrievalEnvironment } from "../../server/ds-history-retrieval/settings";
import { historyImportRoute, importPrefix } from "../../server/ds-history-import/routes";
import type { ImportEnvironment } from "../../server/ds-history-import/job-store";
import { voiceRoute, type VoiceEnvironment } from "../../server/ds-voice/routes";
import { apiJson, methodNotAllowed } from "../../server/http";
import { usageReceiptsRoute } from "../../server/ds-tools/receipts";
import { consumerQuoteRoute } from "../../server/ds-pricing/consumer-quote";
import { priceReviewRoute } from "../../server/ds-pricing/manual-review";
import { publicPriceCatalogRoute } from "../../server/ds-pricing/routes";
import { accountExportRoute, accountRechargeEvidenceRoute } from "../../server/ds-privacy/export";
import { aerisErasurePath, aerisErasureRoute, aerisErasureWalletPath, aerisErasureWalletPreparePath,
  aerisErasureWalletPrepare, aerisErasureWalletStatus } from "../../server/ds-privacy/aeris-erasure-route";
import type { AccountErasureEnvironment } from "../../server/ds-privacy/erasure";
import { operationsRoute } from "../../server/ds-admin/operations";
import { aerisAdminControlRoute } from "../../server/ds-admin/task74-control";
import { aerisAiRoute } from "../../server/ds-models/aeris-ai";
import { sharedWalletRoute } from "../../server/ds-wallet/shared";
import { walletRoute } from "../../server/ds-wallet/read";
import { walletSpendingRoute, type WalletSpendingEnvironment } from "../../server/ds-wallet/spending";
import { rechargeRoute, type RechargeEnvironment } from "../../server/ds-recharge/routes";
import { abuseReportRoute } from "../../server/ds-security/reports";

export const onRequest: PagesFunction<VoiceEnvironment & ImportEnvironment & ProfileMemoryEnvironment & RoleMemoryEnvironment & ConversationMemoryEnvironment & HistoryRetrievalEnvironment & MemoryRuntimeEnvironment & ContextCompressionEnvironment & WalletSpendingEnvironment & RechargeEnvironment & AccountErasureEnvironment>
  = async ({ request, env, waitUntil }) => {
  const url = new URL(request.url);
  if (env.DS_ENV === "production") {
    if (!acceptsFormalRequest(env, request, url)) return apiJson({ error: "NOT_FOUND" }, 404);
  } else if (env.DS_ENV !== "local" && env.DS_ENV !== "preview") {
    return apiJson({ error: "ENVIRONMENT_DISABLED" }, 503);
  }

  const path = url.pathname.replace(/\/$/, "");

  if (path === "/api/internal/aeris-operations/v1") return operationsRoute(request, env);
  if (path === "/api/internal/aeris-admin/v1") return aerisAdminControlRoute(request, env);
  if (path === "/api/internal/aeris-ai/v1") return aerisAiRoute(request, env);
  if (path === "/api/internal/aeris-wallet/v1") return sharedWalletRoute(request, env, waitUntil);
  if (path === aerisErasurePath) return aerisErasureRoute(request, env, waitUntil);
  if (path === aerisErasureWalletPath) return aerisErasureWalletStatus(request, env);
  if (path === aerisErasureWalletPreparePath) return aerisErasureWalletPrepare(request, env);
  if (path.startsWith("/api/auth/")) return authRoute(request, env, path);
  if (path.startsWith("/api/ds-email/")) return dsEmailRoute(request, env, path);
  if (path.startsWith("/api/ds-ownership-review/")) return dsOwnershipReviewRoute(request, env, path);
  if (path.startsWith("/api/ds-ownership/")) return dsOwnershipRoute(request, env, path);
  if (path.startsWith("/api/ds-merge-preview/")) return dsMergePreviewRoute(request, env, path);
  if (path.startsWith("/api/ds-account-merge/")) return dsAccountMergeRoute(request, env, path);
  if (path === "/api/account/eligibility") return eligibilityRoute(request, env);
  if (path === "/api/account/export") return accountExportRoute(request, env);
  if (path === "/api/account/export/recharge-evidence") return accountRechargeEvidenceRoute(request, env);
  if (path === "/api/account/export/usage") return usageReceiptsRoute(request, env);
  if (path === "/api/prices") return publicPriceCatalogRoute(request, env);
  const exportOriginal = request.method === "GET" && /^\/api\/(history\/[^/]+\/export|history\/imports\/attachments\/[^/]+|chat\/files\/library\/[^/]+\/download)$/u.test(path);
  if (!exportOriginal && path !== "/api/health" && path !== "/api/_diagnostics/d1") {
    const denied = await requireCommercialAdmission(request, env, url);
    if (denied) return denied;
  }
  if (path === "/api/admin/models" || path.startsWith("/api/admin/models/")) return modelAdminRoute(request, env, path);
  if (path === "/api/admin/prices/review") return priceReviewRoute(request, env);
  if (path === "/api/admin/billing") return billingRoute(request, env);
  if (path === "/api/admin/recharge") return rechargeRoute(request, env, true, waitUntil);
  if (path.startsWith("/api/admin/business/")) return businessRoute(request, env, path);
  if (path === "/api/abuse-reports" || path === "/api/admin/abuse-reports") return abuseReportRoute(request, env);
  if (path.startsWith("/api/admin/")) return adminRoute(request, env, path);
  if (path === "/api/chat/files" || path.startsWith("/api/chat/files/")) return chatFilesRoute(request, env, path, waitUntil);
  if (path === "/api/conversation-memory") return conversationMemoryRoute(request, env);
  if (path === "/api/memory/chat") return chatMemoryRoute(request, env);
  if (path === contextCompressionPath || path.startsWith(contextCompressionPath + "/")) return contextCompressionRoute(request, env, path);
  if (path === memoryAutomationPath || path.startsWith(memoryAutomationPath + "/")) return intelligentMemoryRoute(request, env, path);
  if (path === "/api/memory" || path.startsWith("/api/memory/")) return profileMemoryRoute(request, env, path);
  if (/^\/api\/roles\/[^/]+\/memory(?:\/|$)/u.test(path)) return roleMemoryRoute(request, env, path);
  if (path === "/api/roles" || path.startsWith("/api/roles/")) return rolesRoute(request, env, path);
  if (path === roleInheritancePath || path.startsWith(roleInheritancePath + "/")) return roleInheritanceRoute(request, env, path);
  if (path === importPrefix || path.startsWith(importPrefix + "/")) return historyImportRoute(request, env, path, waitUntil);
  if (path === "/api/history/retrieval" || path.startsWith("/api/history/retrieval/")) return historyRetrievalRoute(request, env, path);
  if (path === "/api/history" || path.startsWith("/api/history/")) return historyRoute(request, env, path);
  if (path === "/api/voice" || path.startsWith("/api/voice/")) return voiceRoute(request, env, path);
  switch (path) {
    case "/api/account/quote":
      return consumerQuoteRoute(request, env);

    case "/api/account/usage":
      return usageReceiptsRoute(request, env);

    case "/api/account/wallet/spending":
      return walletSpendingRoute(request, env);

    case "/api/account/wallet":
      return walletRoute(request, env);

    case "/api/account/recharge":
      return rechargeRoute(request, env, false, waitUntil);

    case "/api/health":
      if (request.method !== "GET") return methodNotAllowed("GET");
      return apiJson({ status: "ok", stage: env.DS_ENV, release: "p0" });

    case "/api/_diagnostics/d1": {
      // Only for Access-protected Preview; never enabled in Production or local.
      if (env.DS_ENV !== "preview") {
        return apiJson({ error: "NOT_FOUND" }, 404);
      }
      if (request.method !== "GET") return methodNotAllowed("GET");
      if (!env.DB) {
        return apiJson({ error: "DB_BINDING_MISSING" }, 503);
      }
      try {
        const result = await env.DB.prepare("SELECT 1 AS ping").first<{ ping: number }>();
        if (result?.ping !== 1) throw new Error("Unexpected read-only database result");
        return apiJson({ status: "ok", stage: "preview", database: "connected" });
      } catch {
        // Do not expose D1 internal errors or resource identifiers.
        return apiJson({ error: "DB_READ_FAILED" }, 503);
      }
    }

    case "/api/chat/models":
      return chatModelsRoute(request, env);

    case "/api/chat/cancel":
      return chatCancelRoute(request, env);

    case "/api/chat":
      return chatRoute(request, env, waitUntil);

    default:
      return apiJson({ error: "NOT_FOUND" }, 404);
  }
};
