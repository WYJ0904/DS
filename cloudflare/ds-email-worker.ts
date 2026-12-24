import { readRechargeReviewNotice, rechargeEmailAllowlist, rechargeReviewEmailEndpoint } from "../server/ds-recharge/notifications";
import { apiHeaders, readJsonObject } from "../server/http";
import { deliveryUrl, emailCodeLifetime, isEmailCode, normalizeEmail, productionDeliveryUrl } from "../server/ds-email/policy";

interface DeliveryEnv {
  EMAIL?: SendEmail;
  DS_EMAIL_PREVIEW_RECIPIENT?: string;
  DS_EMAIL_PRODUCTION_ENABLED?: string;
  DS_RECHARGE_NOTIFICATIONS_ENABLED?: string;
  DS_RECHARGE_REVIEW_EMAIL_RECIPIENTS?: string;
}

async function sendRechargeReview(request: Request, env: DeliveryEnv) {
  const allowlist = rechargeEmailAllowlist(env.DS_RECHARGE_REVIEW_EMAIL_RECIPIENTS);
  if (!env.EMAIL || env.DS_RECHARGE_NOTIFICATIONS_ENABLED !== "true" || allowlist.size === 0) return 503;
  const input = await readJsonObject(request, 1024).catch(() => null);
  const email = input && normalizeEmail(input.email);
  const notice = input && readRechargeReviewNotice(input);
  if (!input || Object.keys(input).length !== 5 || !email || input.email !== email || !notice) return 400;
  if (!allowlist.has(email)) return 403;
  const previewRecipient = normalizeEmail(env.DS_EMAIL_PREVIEW_RECIPIENT);
  if (env.DS_EMAIL_PRODUCTION_ENABLED === undefined && email !== previewRecipient) return 403;
  const provider = notice.provider === "wechat_pay" ? "微信支付" : "支付宝";
  const paid = (notice.paidFen / 100).toFixed(2);
  const gift = (notice.giftFen / 100).toFixed(2);
  const review = "https://ds.example.invalid/admin";
  const details = provider + " 实付 ¥" + paid + "，赠额 ¥" + gift + "。";
  try {
    const receipt = await env.EMAIL.send({
      to: email,
      from: { email: "noreply@example.invalid", name: "DS" },
      subject: "DS 充值待审核",
      text: ["订单 " + notice.orderId, details, review].join("\n"),
      html: '<p>订单 ' + notice.orderId + '</p><p>' + details + '</p><p><a href="' + review + '">打开 DS 后台</a></p>',
    });
    return typeof receipt?.messageId === "string" && receipt.messageId.length > 0 ? 204 : 502;
  } catch {
    return 502;
  }
}

export default {
  async fetch(request: Request, env: DeliveryEnv): Promise<Response> {
    const result = (status: number) => new Response(null, { status, headers: apiHeaders });
    // The private binding accepts fixed templates.
    if (request.url === rechargeReviewEmailEndpoint && request.method === "POST") {
      return result(await sendRechargeReview(request, env));
    }
    const production = env.DS_EMAIL_PRODUCTION_ENABLED !== undefined;
    const endpoint = production ? productionDeliveryUrl : deliveryUrl;
    if (request.url !== endpoint || request.method !== "POST") return result(404);
    const previewRecipient = normalizeEmail(env.DS_EMAIL_PREVIEW_RECIPIENT);
    if (!env.EMAIL || (production
      ? env.DS_EMAIL_PRODUCTION_ENABLED !== "true" || env.DS_EMAIL_PREVIEW_RECIPIENT !== undefined
      : !previewRecipient)) return result(503);
    const input = await readJsonObject(request, 1024).catch(() => null);
    if (!input || Object.keys(input).length !== 2 || typeof input.email !== "string"
      || input.email !== normalizeEmail(input.email) || !isEmailCode(input.code)) {
      return result(400);
    }
    if (!production && input.email !== previewRecipient) return result(403);
    const subject = "DS 邮箱验证码";
    const minutes = emailCodeLifetime / 60;
    try {
      const receipt = await env.EMAIL.send({
        to: input.email,
        from: { email: "noreply@example.invalid", name: "DS" },
        subject,
        text: `你的 DS 邮箱验证码是：${input.code}\n\n验证码在 ${minutes} 分钟内有效。如果你未请求验证，请忽略此邮件。`,
        html: `<p>你的 DS 邮箱验证码是：<strong>${input.code}</strong></p><p>验证码在 ${minutes} 分钟内有效。如果你未请求验证，请忽略此邮件。</p>`,
      });
      return result(typeof receipt?.messageId === "string" && receipt.messageId.length > 0 ? 204 : 503);
    } catch {
      return result(503);
    }
  },
} satisfies ExportedHandler<DeliveryEnv>;
