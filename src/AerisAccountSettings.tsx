import { useEffect, useState, type FormEvent } from "react";
import { Button } from "./deepseek-ui/Button";
import { IconButton } from "./deepseek-ui/IconButton";
import { IconRefreshOutline16 } from "./icons";
import { AccountInput, NewPasswordFields } from "./NativeLogin";
import { accountError, accountPreviewRestricted, setting } from "./account-api";
import type { AccountProfile as Profile, ReadAccountProfile } from "./account-prefetch";
import "./account-controls.css";
interface Device {
  id: string;
  kind: "web" | "android";
  client: string;
  current: boolean;
  valid: boolean;
}
interface Security {
  email: string;
  mfa_method: string;
  enrollment_enabled: boolean;
  email_sending_enabled: boolean;
  sessions: Device[];
}

const settings = {
  profile_save: { label: "修改账号名", scope: "profile_change" },
  password_change: { label: "修改密码", scope: "password_change" },
  email_start: { label: "绑定或修改 Aeris 安全邮箱", scope: "email_change" },
  mfa_start: { label: "启用或更改双重验证", scope: "mfa_change" },
  mfa_disable: { label: "关闭双重验证", scope: "mfa_change" },
  recovery_codes: { label: "重新生成恢复码", scope: "recovery_regenerate" },
  devices_revoke: { label: "撤销设备会话", scope: "sessions_revoke" },
} as const;
type Operation = keyof typeof settings;
type Phase = { type: "reauth" } | { type: "stepup"; ref: string } |
  { type: "edit"; ref: string; profile?: Profile } |
  { type: "confirm"; ref: string; method?: string; secret?: string };

export function AerisAccountSettings({ context, readProfile, onSecurityChange }: {
  context: string;
  readProfile: ReadAccountProfile;
  onSecurityChange: () => void;
}) {
  const [profile, setProfile] = useState<Profile>();
  const [security, setSecurity] = useState<Security>();
  const [operation, setOperation] = useState<Operation>("profile_save");
  const [phase, setPhase] = useState<Phase>({ type: "reauth" });
  const [notice, setNotice] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [reauthenticate, setReauthenticate] = useState(false);
  const [previewRestricted, setPreviewRestricted] = useState(false);

  function report(error: unknown) {
    if (error instanceof Error && error.message === accountPreviewRestricted) {
      setPreviewRestricted(true);
      setProfile(undefined);
      setSecurity(undefined);
    }
    setNotice(accountError(error));
  }

  async function refresh(signal?: AbortSignal, fresh = true) {
    const [nextProfile, nextSecurity] = await Promise.all([
      readProfile(fresh),
      setting(context, "security", {}, signal),
    ]);
    if (!signal?.aborted) {
      setProfile(nextProfile);
      setSecurity(nextSecurity as unknown as Security);
    }
  }

  useEffect(() => {
    const abort = new AbortController();
    void refresh(abort.signal, false).catch(error => { if (!abort.signal.aborted) report(error); });
    return () => abort.abort();
  }, []);

  function choose(next: Operation) {
    setOperation(next);
    setPhase({ type: "reauth" });
    setNotice("");
    setCodes([]);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields: Record<string, unknown> = Object.fromEntries(new FormData(form));
    for (const field of form.querySelectorAll<HTMLInputElement>('input[type="password"], input[autocomplete="one-time-code"]')) {
      field.value = "";
    }
    setBusy(true);
    setNotice("");
    try {
      if (phase.type === "reauth" || phase.type === "stepup") {
        const result = phase.type === "reauth"
          ? await setting(context, "stepup", { password: fields.password, scope: settings[operation].scope })
          : await setting(context, "stepup_verify", { ref: phase.ref, code: fields.code });
        if (typeof result.ref !== "string") throw new Error("AUTH_UNAVAILABLE");
        setPhase(result.verification === "ready"
          ? { type: "edit", ref: result.ref, profile }
          : { type: "stepup", ref: result.ref });
        return;
      }
      if (phase.type === "edit" && operation === "profile_save") fields.expected_revision = phase.profile?.revision;
      if (phase.type === "edit" && operation === "devices_revoke") {
        const device = security?.sessions.find(item => item.id === fields.device);
        if (!device) throw new Error("INVALID_REQUEST");
        delete fields.device;
        fields.id = device.id;
        fields.kind = device.kind;
        fields.mode = "single";
      }
      const action = phase.type === "confirm" ? (operation === "email_start" ? "email_confirm" : "mfa_confirm") : operation;
      const result = await setting(context, action, { ...fields, ref: phase.ref });
      if (action === "profile_save") {
        setProfile(result as unknown as Profile);
        void readProfile(true).catch(() => undefined);
      }
      if (result.verification === "challenge" && typeof result.ref === "string") {
        setPhase({ type: "confirm", ref: result.ref, method: fields.method as string | undefined, secret: result.secret as string | undefined });
        if (action === "email_start" || fields.method === "email") setNotice("验证码请求已提交，请查看收件箱。");
        return;
      }
      if (Array.isArray(result.recovery_codes)) setCodes(result.recovery_codes.map(String));
      if (action !== "profile_save") onSecurityChange();
      setReauthenticate(result.session_invalidated === true);
      setPhase({ type: "reauth" });
      setNotice(result.session_invalidated ? "安全设置已更新，请重新登录。" : "已保存。");
      if (!result.session_invalidated && action !== "profile_save") {
        await refresh().catch(() => setNotice("已保存，暂时无法刷新资料。"));
      }
    } catch (error) {
      report(error);
      if (error instanceof Error && ["profile_conflict", "security_state_changed"].includes(error.message)) {
        if (error.message === "security_state_changed") onSecurityChange();
        setPhase({ type: "reauth" });
        await refresh().catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  const activeDevices = security?.sessions.filter(device => device.valid) ?? [];
  return <section className="account-settings" aria-label="Aeris 账户资料与安全">
    <header className="aeris-account-heading">
      <h2>Aeris 账户资料与安全</h2>
      {!previewRestricted && <IconButton size="xl" icon={<IconRefreshOutline16 />} tooltip="刷新资料"
        disabled={busy || reauthenticate} onClick={() => void refresh().then(() => setNotice("")).catch(report)} />}
    </header>
    {profile ? <p>账号名 {profile.username}{profile.registered_at && " · 注册日期 " + profile.registered_at.slice(0, 10)}</p>
      : !notice && <div className="skeleton-line" aria-hidden="true" />}
    {security && <>
      <p>Aeris 安全邮箱 {security.email || "未绑定"} · 双重验证 {security.mfa_method === "none" ? "未启用" : security.mfa_method.toUpperCase()}</p>
      {activeDevices.length > 0 && <details>
        <summary>设备会话（{activeDevices.length}）</summary>
        <ul>{activeDevices.map(device => <li key={device.id}>{device.client || device.kind}{device.current ? "（当前会话）" : ""}</li>)}</ul>
      </details>}
    </>}
    {!security && !notice && <div className="skeleton-line" aria-hidden="true" />}
    {notice && <p role="status">{notice}</p>}
    {codes.length > 0 && <div className="account-policies">
      <p>请妥善保管一次性恢复码。此页面关闭后将不再显示。</p>
      <ul>{codes.map(code => <li key={code}><code>{code}</code></li>)}</ul>
    </div>}
    {reauthenticate ? <Button type="button" variant="outlined" onClick={() => window.location.reload()}>重新登录</Button>
      : profile && security && <form className="account-form" key={operation + phase.type} onSubmit={event => void submit(event)}>
        <label className="account-field">安全操作
          <select value={operation} disabled={busy} onChange={event => choose(event.target.value as Operation)}>
            {Object.entries(settings).map(([key, value]) => <option key={key} value={key} disabled={
              (key === "profile_save" && !profile.username_editable) ||
              (key === "email_start" && !security.email_sending_enabled) ||
              (key === "mfa_start" && !security.enrollment_enabled) ||
              ((key === "mfa_disable" || key === "recovery_codes") && security.mfa_method === "none")
            }>{value.label}</option>)}
          </select>
        </label>
        {phase.type === "reauth" && <AccountInput name="password" label="当前密码" type="password" autoComplete="current-password" />}
        {phase.type === "stepup" && <AccountInput name="code" label="安全验证码或恢复码" autoComplete="one-time-code" />}
        {phase.type === "edit" && <>
          {operation === "profile_save" && <AccountInput name="username" label="新账号名" defaultValue={phase.profile?.username} />}
          {operation === "password_change" && <NewPasswordFields />}
          {operation === "email_start" && <AccountInput name="email" type="email" label="新 Aeris 安全邮箱" autoComplete="email" />}
          {operation === "mfa_start" && <label className="account-field">双重验证方式
            <select name="method"><option value="totp">验证器 (TOTP)</option>
              {security.email && security.email_sending_enabled && <option value="email">安全邮箱验证码</option>}
            </select>
          </label>}
          {operation === "devices_revoke" && <label className="account-field">要撤销的设备
            <select name="device" required>
              {activeDevices.map(device => <option key={device.id} value={device.id}>{device.client || device.kind}{device.current ? "（当前会话）" : ""}</option>)}
            </select>
          </label>}
        </>}
        {phase.type === "confirm" && <>
          {phase.secret && <p>将此密钥添加到验证器，再输入生成的代码。<br /><code>{phase.secret}</code></p>}
          <AccountInput name="code" label="确认验证码" autoComplete="one-time-code" />
        </>}
        <div className="account-actions">
          <Button type="submit" disabled={busy || (operation === "profile_save" && !profile.username_editable)}>
            {busy ? "正在处理…" : phase.type === "reauth" ? "验证身份" : "确认"}
          </Button>
          {phase.type !== "reauth" && <Button type="button" variant="outlined" disabled={busy} onClick={() => choose(operation)}>取消</Button>}
        </div>
      </form>}
  </section>;
}
