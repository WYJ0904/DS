import { useEffect, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import "./account-controls.css";
import { accountError, accountRequest, newPasswordMinLength, newPasswordRequirements, notifySessionChanged } from "./account-api";
import { AdmissionAgreement } from "./AdmissionAgreement";

type Mode = "login" | "register" | "recovery";
type Stage = "login_verify" | "recovery_finish" | "password_force" | "policy_required";
type Flow = { stage: Stage; flow: string; method?: string };

export function AccountInput({ name, label, type = "text", autoComplete, defaultValue, minLength }: {
  name: string; label: string; type?: string; autoComplete?: string; defaultValue?: string; minLength?: number;
}) {
  return <label className="account-field">{label}
    <input name={name} type={type} autoComplete={autoComplete} defaultValue={defaultValue}
      minLength={minLength} maxLength={type === "password" ? 256 : 254} required />
  </label>;
}

export function NewPasswordFields() {
  return <>
    <AccountInput name="new_secret" label="新密码" type="password" autoComplete="new-password" minLength={newPasswordMinLength} />
    <AccountInput name="confirm_secret" label="确认新密码" type="password" autoComplete="new-password" minLength={newPasswordMinLength} />
    <p>{newPasswordRequirements}</p>
  </>;
}

export function NativeLogin({ switching = false, cancel, authenticatedDestination }: {
  switching?: boolean; cancel?: () => void; authenticatedDestination?: string;
}) {
  const [mode, setMode] = useState<Mode>("login");
  const [flow, setFlow] = useState<Flow>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [recoveryMethod, setRecoveryMethod] = useState("email");
  const [policies, setPolicies] = useState<{ versions: Record<string, string>; documents: { title: string; body: string }[];
    admission?: { version: string } }>();
  const [challenge, setChallenge] = useState<{ email: string; challengeId: string; resendAt: number }>();
  const [sending, setSending] = useState(false);
  const [clock, setClock] = useState(() => Date.now() / 1000);
  const commercialSignup = !flow && mode === "register" && policies?.admission;
  const [policyRetry, setPolicyRetry] = useState(0);
  const [policyFailed, setPolicyFailed] = useState(false);
  const needsPolicy = flow?.stage === "policy_required" || (!flow && mode === "register");
  const resendIn = Math.max(0, Math.ceil((challenge?.resendAt ?? 0) - clock));

  useEffect(() => {
    if (!challenge) return;
    const interval = window.setInterval(() => setClock(Date.now() / 1000), 1000);
    return () => window.clearInterval(interval);
  }, [challenge]);

  useEffect(() => {
    if (!needsPolicy) { setPolicies(undefined); setPolicyFailed(false); return; }
    const controller = new AbortController();
    void accountRequest("policies", undefined, controller.signal).then((data) => {
      if (!controller.signal.aborted) setPolicies(data as unknown as NonNullable<typeof policies>);
    }).catch(error => {
      if (!controller.signal.aborted) { setPolicyFailed(true); setNotice(accountError(error)); }
    });
    return () => controller.abort();
  }, [needsPolicy, policyRetry]);

  function selectMode(next: Mode) {
    setMode(next);
    setFlow(undefined);
    setNotice("");
    setChallenge(undefined);
  }

  async function sendRegistrationCode(button: HTMLButtonElement) {
    const email = button.form?.elements.namedItem("email");
    if (!(email instanceof HTMLInputElement) || !email.reportValidity()) return;
    const value = email.value.trim().toLowerCase();
    setNotice("");
    setSending(true);
    try {
      const data = await accountRequest("register/code", { email: value });
      if (typeof data.challengeId !== "string" || typeof data.resendAt !== "number") throw new Error("AUTH_UNAVAILABLE");
      setClock(Date.now() / 1000);
      setChallenge({ email: value, challengeId: data.challengeId, resendAt: data.resendAt });
      setNotice("验证码已发送，请检查邮箱。");
      button.form?.querySelector<HTMLInputElement>('input[name="code"]')?.focus();
    } catch (error) {
      setNotice(accountError(error));
    } finally {
      setSending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input: Record<string, unknown> = Object.fromEntries(new FormData(form));
    if (needsPolicy) {
      if (!policies) return;
      input.terms_accepted = input.terms_accepted === "on";
      input.policy_versions = policies.versions;
    }
    if (mode === "register" && !flow) {
      input.secret = input.new_secret;
      delete input.new_secret;
    }
    if (commercialSignup) {
      if (!challenge || challenge.email !== String(input.email ?? "").trim().toLowerCase()) {
        setNotice("请先获取当前邮箱的验证码。");
        return;
      }
      input.challengeId = challenge.challengeId;
      input.acceptedTermsVersion = commercialSignup.version;
    } else {
      for (const field of form.querySelectorAll<HTMLInputElement>('input[type="password"], input[autocomplete="one-time-code"]')) {
        field.value = "";
      }
    }
    setBusy(true);
    setNotice("");
    try {
      const result = await accountRequest(flow ? "continue" : mode, flow ? { ...input, ...flow } : input);
      if (result.stage === "authenticated") {
        notifySessionChanged();
        window.location.replace(authenticatedDestination ?? (commercialSignup ? "/" : "/account"));
        return;
      }
      if (result.stage === "signin_required") {
        selectMode("login");
        setNotice(mode === "register" ? "注册完成。请使用新账号登录。" : "密码已更新，请重新登录。");
        return;
      }
      setFlow(result as Flow);
      if (result.stage === "recovery_finish") {
        setNotice(recoveryMethod === "email"
          ? "恢复请求已受理。只有账号和已验证的 Aeris 邮箱匹配时，才会尝试发送验证码。"
          : "请用已配置的验证方式继续。");
      }
    } catch (error) {
      setNotice(accountError(error));
    } finally {
      setBusy(false);
    }
  }

  const submitLabel = busy ? "正在处理…" : flow ? "确认" : mode === "register" ? commercialSignup ? "注册" : "注册 Aeris 账户"
    : mode === "recovery" ? "发起密码找回" : "登录";
  return <>
    {!flow && <nav className="account-actions account-mode-selector" aria-label="账户操作">
      <Button type="button" variant="outlined" aria-pressed={mode === "login"} disabled={busy || sending} onClick={() => selectMode("login")}>登录</Button>
      <Button type="button" variant="outlined" aria-pressed={mode === "register"} disabled={busy || sending} onClick={() => selectMode("register")}>注册</Button>
      <Button type="button" variant="outlined" aria-pressed={mode === "recovery"} disabled={busy || sending} onClick={() => selectMode("recovery")}>忘记密码</Button>
    </nav>}
    <form className="account-form" key={flow?.stage ?? mode} onSubmit={event => void submit(event)}>
      {!flow && <AccountInput name="username" label="Aeris 账号名" autoComplete="username" />}
      {!flow && mode === "login" && <AccountInput name="secret" label="密码" type="password" autoComplete="current-password" />}
      {!flow && mode === "register" && <NewPasswordFields />}
      {commercialSignup && <>
        <AccountInput name="email" label="邮箱" type="email" autoComplete="email" />
        <div className="admission-code-controls">
          <label className="account-field">邮箱验证码
            <input name="code" type="text" inputMode="numeric" autoComplete="one-time-code"
              pattern="[0-9]{6}" maxLength={6} required />
          </label>
          <Button type="button" variant="outlined" disabled={busy || sending || resendIn > 0}
            onClick={event => void sendRegistrationCode(event.currentTarget)}>
            {sending ? "发送中…" : resendIn ? "重发 " + resendIn + " 秒" : challenge ? "重发验证码" : "获取验证码"}
          </Button>
        </div>
      </>}
      {!flow && mode === "recovery" && <>
        <label className="account-field">验证方式
          <select name="method" value={recoveryMethod} onChange={event => setRecoveryMethod(event.target.value)}>
            <option value="email">Aeris 已验证邮箱</option><option value="totp">验证器 (TOTP)</option><option value="recovery">一次性恢复码</option>
          </select>
        </label>
        {recoveryMethod === "email" && <AccountInput name="email" label="Aeris 已验证邮箱" type="email" autoComplete="email" />}
      </>}
      {flow?.stage === "login_verify" && <AccountInput name="code" label={flow.method === "email" ? "邮箱验证码" : "验证器代码或恢复码"}
        autoComplete="one-time-code" />}
      {flow?.stage === "recovery_finish" && <AccountInput name="code" label="验证码或恢复码" autoComplete="one-time-code" />}
      {(flow?.stage === "recovery_finish" || flow?.stage === "password_force") && <NewPasswordFields />}
      {needsPolicy && (policies ? <div className="account-policies">
        {commercialSignup && <AdmissionAgreement aeris />}
        {policies.documents.map(document => <details key={document.title}><summary>{document.title}</summary><p>{document.body}</p></details>)}
        {!commercialSignup && <label><input name="terms_accepted" type="checkbox" required /> 我同意当前 Aeris 服务条款，并确认已阅读隐私与安全说明。</label>}
      </div> : policyFailed ? <Button variant="outlined" type="button" onClick={() => {
        setNotice(""); setPolicyFailed(false); setPolicyRetry(value => value + 1);
      }}>重新读取要求</Button> : <p role="status">{flow ? "正在读取 Aeris 政策…" : "正在确认注册要求…"}</p>)}
      {notice && <p role="status" key={notice} data-motion-receipt>{notice}</p>}
      <div className="account-actions">
        {(!needsPolicy || policies) && <Button type="submit" disabled={busy || sending}>{submitLabel}</Button>}
        {(flow || switching) && <Button type="button" variant="outlined" disabled={busy}
          onClick={() => { if (flow) selectMode("login"); else cancel?.(); }}>取消</Button>}
      </div>
    </form>
  </>;
}
