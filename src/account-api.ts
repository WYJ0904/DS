export const sessionChangeChannel = "ds-session-changed";
export const accountPreviewRestricted = "AERIS_ACCOUNT_PREVIEW_RESTRICTED";

export function notifySessionChanged() {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(sessionChangeChannel);
  channel.postMessage("changed");
  channel.close();
}

// A renewal and a new login can both write the same browser cookie. Keep cookie
// writers in order across tabs so a delayed renewal cannot replace a new login.
export async function writeSessionCookie<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const run = () => {
    signal.throwIfAborted();
    return operation();
  };
  return navigator.locks ? navigator.locks.request("ds-session-cookie", { signal }, run) : run();
}

export async function accountRequest(path: string, body?: Record<string, unknown>, signal?: AbortSignal) {
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(18_000)]) : AbortSignal.timeout(18_000);
  const send = () => fetch("/api/auth/" + path, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    redirect: "error",
    headers: body ? { "Content-Type": "application/json", "X-DS-CSRF": "1" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: requestSignal,
  });
  const writesCookie = path === "login" || path === "continue" || path === "recovery" || path === "register" || path === "register/code";
  const response = await (writesCookie ? writeSessionCookie(send, requestSignal) : send());
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("AUTH_UNAVAILABLE");
  const data = result as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "AUTH_UNAVAILABLE");
  return data;
}

export function setting(context: string, operation: string, input: Record<string, unknown>, signal?: AbortSignal) {
  return accountRequest("account", { context, operation, input }, signal);
}

export const newPasswordMinLength = 8;
export const newPasswordRequirements = `至少 ${newPasswordMinLength} 位，包含大小写字母、数字和特殊符号。`;

export function accountError(error: unknown): string {
  switch (error instanceof Error ? error.message : "") {
    case accountPreviewRestricted: return "当前预览使用合成身份。Aeris 账户资料读取和安全设置更改在此不可用。";
    case "invalid_credentials":
    case "invalid_secret": return "账号名或密码不正确。";
    case "account_banned":
    case "account_unavailable":
    case "ACCOUNT_UNAVAILABLE": return "此账户目前无法使用。";
    case "flow_expired":
    case "security_verification_failed":
    case "stepup_required": return "验证码或安全凭据无效，请重新验证。";
    case "profile_conflict":
    case "security_state_changed": return "账户资料或安全状态已变更，请刷新后重试。";
    case "ACCOUNT_CONTEXT_CHANGED": return "当前会话已切换，请刷新账户页面后重试。";
    case "username_taken":
    case "username_unavailable":
    case "username_exists": return "此账号名不可用。";
    case "secret_mismatch": return "两次输入的密码不一致。";
    case "secret_too_short":
    case "secret_policy_failed":
    case "invalid_secret_length": return `新密码须${newPasswordRequirements}`;
    case "login_rate_limited":
    case "login_identifier_rate_limited":
    case "task27_rate_limited":
    case "rate_limited": return "请求过于频繁，请稍后再试。";
    case "email_sending_unavailable": return "Aeris 邮件服务暂不可用。若已设置 TOTP 或恢复码，可使用相应方式找回密码。";
    case "email_recipient_not_allowlisted": return "当前无法向此邮箱发送验证码。";
    case "DS_EMAIL_INVALID_ADDRESS": return "请输入有效的邮箱地址。";
    case "DS_EMAIL_WRONG_CODE": return "验证码不正确。";
    case "DS_EMAIL_CODE_EXPIRED": return "验证码已过期，请重新发送。";
    case "DS_EMAIL_ATTEMPTS_EXHAUSTED": return "验证次数已用完，请重新发送验证码。";
    case "DS_EMAIL_CHALLENGE_CHANGED": return "验证码请求已变更，请重新发送。";
    case "DS_EMAIL_ALREADY_IN_USE": return "此邮箱已有 DS 准入资格。请登录原账户，或更换邮箱。";
    case "DS_EMAIL_RATE_LIMITED": return "验证码请求过于频繁，请稍后重试。";
    case "DS_EMAIL_DELIVERY_UNAVAILABLE": return "验证码暂时无法发送，请稍后重试。";
    case "DS_REGISTRATION_ADMISSION_REQUIRED": return "请用刚创建的账户登录，核对 DS 准入状态。";
    case "session_invalid":
    case "SESSION_INVALID":
    case "authentication_required":
    case "AUTHENTICATION_REQUIRED": return "会话已失效，请重新登录。";
    case "invalid_username":
    case "INVALID_REQUEST":
    case "invalid_request": return "请检查账号资料及输入。";
    default: return "暂时无法完成操作，请检查网络后重试。";
  }
}
