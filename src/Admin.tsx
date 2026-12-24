import { useEffect, useState, type FormEvent } from "react";
import { AdminSkeleton } from "./AdminSkeleton";
import { DsModelManagement } from "./DsModelManagement";
import { BusinessAdmin } from "./BusinessAdmin";
import { AdminWallet } from "./AdminWallet";
import { Button } from "./deepseek-ui/Button";
import { AbuseReportsAdmin } from "./AbuseReportsAdmin";
import { SupplierBilling } from "./SupplierBilling";
import { RechargeAdmin } from "./RechargeAdmin";
import { useOperationConfirmation } from "./OperationQuoteDialog";
import type { AdminRole, AdminUser, AdminUserDetails } from "../server/contracts/ds-admin";
import "./admin.css";

type Session = { role: AdminRole; context: string; finance?: { wallet: boolean; export: boolean } };
type Panel = "users" | "roles" | "models" | "billing" | "business" | "recharge" | "reports";
type Setup = { mode: "code" | "identity"; context: string; username: string };
type Page = { users: AdminUser[]; page: number; hasMore: boolean };
const panels: Record<Panel, string> = { users: "用户", roles: "管理员角色", models: "模型接入", business: "商业运营", billing: "供应商账务", recharge: "充值审核", reports: "举报管理" };
const roleLabels = { user: "普通用户", admin: "管理员", super_admin: "超级管理员" };

class AdminError extends Error {
  constructor(readonly result: { error?: string; ownerSetup?: Setup["mode"]; context?: string; username?: string }) {
    super(result.error);
  }
}

async function adminRequest<T>(path: string, options?: {
  context?: string;
  body?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<T> {
  const { context, body, signal, timeoutMs = 18_000 } = options ?? {};
  const timeout = AbortSignal.timeout(timeoutMs);
  const headers = new Headers({ "X-DS-CSRF": "1" });
  if (context) headers.set("X-DS-Admin-Context", context);
  if (body) headers.set("Content-Type", "application/json");
  const response = await fetch("/api/admin/" + path, {
    method: body ? "POST" : "GET", headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store", redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = await response.json();
  if (!response.ok) throw new AdminError(data);
  return data as T;
}

function describe(error: unknown) {
  switch (error instanceof Error ? error.message : "") {
    case "AUTHENTICATION_REQUIRED":
    case "SESSION_INVALID": return "请使用 Aeris 账户登录 DS 后再打开管理后台。";
    case "ADMIN_REQUIRED": return "当前账户没有 DS 管理员权限。";
    case "SUPER_ADMIN_REQUIRED": return "只有 DS 超级管理员可以管理角色。";
    case "OWNER_CODE_INVALID": return "初始化代码无效。";
    case "OWNER_BINDING_UNAVAILABLE": return "初始化未完成。请重新登录 DS 后打开此页，或刷新查看当前绑定状态。";
    case "PRIVILEGED_REVIEW_REQUIRED": return "此账户受管理员或合户保护，需要授权复核。";
    case "ACCOUNT_CONTEXT_CHANGED": return "当前登录会话已切换，请重新打开管理后台。";
    case "RECENT_AUTHENTICATION_REQUIRED": return "请前往 DS 账户中心重新登录，再回来操作。";
    case "DS_ADMIN_STATE_CHANGED": return "账户状态已变化，请重新加载后再操作。";
    case "USER_NOT_FOUND": return "找不到此 DS 用户，或当前角色无权查看。";
    case "INVALID_REQUEST": return "请检查查询或表单内容。";
    default: return "操作暂时无法完成，请重试。";
  }
}

function userStatus(user: AdminUser) {
  if (user.deleted) return "已删除";
  if (user.localStatus === "suspended") {
    if (user.restriction === "ban") return "已封禁";
    if (user.restriction === "disable") return "已停用";
    return "受限";
  }
  return user.localStatus === "active" ? "有效" : "待完成账户设置";
}

function UserDetails({ id, context, walletAllowed, onBack }: { id: string; context: string; walletAllowed: boolean; onBack: () => void }) {
  const { confirm, dialog } = useOperationConfirmation();
  const [user, setUser] = useState<AdminUserDetails>();
  const [displayName, setDisplayName] = useState("");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setUser(undefined);
    void adminRequest<{ user: AdminUserDetails }>("users/" + id, { context, signal: controller.signal })
      .then(({ user }) => { setUser(user); setDisplayName(user.displayName ?? ""); })
      .catch(failure => { if (!controller.signal.aborted) setError(describe(failure)); });
    return () => controller.abort();
  }, [id, context, revision]);

  async function save(action: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { user: updated } = await adminRequest<{ user: AdminUserDetails }>("users/" + id, {
        context, body: action === "profile" ? { action, displayName } : { action },
      });
      setUser(updated);
      setDisplayName(updated.displayName ?? "");
      setNotice(action === "profile" ? "DS 资料已保存。" : "操作已完成。");
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(false);
    }
  }

  function action(operation: string, text: string, confirmation?: string) {
    const danger = ["ban", "disable", "delete"].includes(operation);
    return <Button type="button" disabled={busy}
      variant={danger ? "dangerOutlined" : "outlined"}
      onClick={async () => {
        if (!confirmation || await confirm({ kind: "action", title: confirmation, label: text, danger },
          new AbortController().signal)) await save(operation);
      }}>{text}</Button>;
  }

  return <section className="placeholder-panel ds-admin-panel" aria-labelledby="ds-admin-user-title">
    {dialog}
    <h2 id="ds-admin-user-title">用户详情</h2>
    <div className="account-actions">
      <Button type="button" variant="outlined" disabled={busy} onClick={onBack}>返回用户列表</Button>
      <Button type="button" variant="outlined" disabled={busy} onClick={() => setRevision(value => value + 1)}>重新加载</Button>
    </div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!user && !error && <p role="status">正在加载用户…</p>}
    {user && <>
      <dl className="ds-merge-fields">
        <div><dt>DS 用户 ID</dt><dd><bdi>{user.id}</bdi></dd></div>
        <div><dt>状态</dt><dd>{userStatus(user)} · {roleLabels[user.role]}</dd></div>
        <div><dt>DS 邮箱</dt><dd>{user.dsEmail ? <bdi>{user.dsEmail}</bdi> : "尚未验证"}</dd></div>
        <div><dt>Aeris 身份来源</dt><dd>{user.issuer ? <bdi>{user.issuer}</bdi> : "尚未关联"}</dd></div>
      </dl>
      <p>账号名、密码、MFA 和安全邮箱由 Aeris 账户系统管理。</p>
      {user.role === "user" && !user.deleted && <form className="account-form" onSubmit={event => {
        event.preventDefault();
        void save("profile");
      }}>
        <label className="account-field">DS 显示名称
          <input value={displayName} disabled={busy} maxLength={80}
            onChange={event => setDisplayName(event.target.value)} />
        </label>
        <div className="account-actions"><Button type="submit" disabled={busy}>保存资料</Button></div>
      </form>}
      {user.role === "admin" && <p>可在管理员角色中撤销权限，再管理该用户的账户状态。</p>}
      {user.role === "super_admin" && <p>超级管理员账户需要授权复核。</p>}
      {user.deleted === 1 && <p>DS 登录已关闭。恢复时保留原账户标识及删除前已有的限制。</p>}
      <div className="account-actions">
        {user.role === "user" && (user.deleted ? action("restore", "恢复已删除账户", "恢复此 DS 账户？") : <>
          {user.localStatus !== "suspended" && <>
            {action("disable", "停用", "停用此 DS 账户并撤销现有 DS 会话及登录授权？")}
            {action("ban", "封禁", "封禁此 DS 账户并撤销现有 DS 会话及登录授权？")}
          </>}
          {user.localStatus === "suspended" && user.restriction === "disable" && action("enable", "恢复使用")}
          {user.localStatus === "suspended" && user.restriction === "ban" && action("unban", "解封")}
          {action("delete", "删除 DS 账户", "删除此 DS 账户并撤销现有 DS 会话及登录授权？可由管理员恢复。")}
        </>)}
        {user.revocationsPending === 1 && action("retry_revocations", "重试撤销登录授权")}
      </div>
      {user.revocationsPending === 1 && <p role="status">DS 会话已失效，仍有登录授权等待撤销或过期。</p>}
      {walletAllowed && <AdminWallet key={context + id} id={id} context={context} send={adminRequest} />}
    </>}
  </section>;
}

function UserList({ context, roles, walletAllowed }: { context: string; roles: boolean; walletAllowed: boolean }) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<Page>();
  const [selection, select] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const path = roles ? "roles" : "users";
  const { confirm, dialog } = useOperationConfirmation();

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q: query, page: String(page) });
    setError("");
    setList(undefined);
    void adminRequest<Page>(path + "?" + params, { context, signal: controller.signal })
      .then(setList).catch(failure => { if (!controller.signal.aborted) setError(describe(failure)); });
    return () => controller.abort();
  }, [context, path, query, page, revision]);

  async function changeRole(user: AdminUser) {
    const adding = user.role === "user";
    const label = adding ? "授予管理员权限" : "撤销管理员权限";
    if (busy || !await confirm({ kind: "action", title: label + "？", label, danger: !adding,
      detail: adding ? "该用户需要重新登录。" : "该用户的现有 DS 会话将失效。" }, new AbortController().signal)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await adminRequest("roles", { context, body: { userId: user.id, action: adding ? "grant_admin" : "revoke_admin" } });
      setNotice(adding ? "已授予管理员权限。" : "已撤销管理员权限。");
      setRevision(value => value + 1);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(false);
    }
  }

  if (selection) return <UserDetails id={selection} context={context} walletAllowed={walletAllowed} onBack={() => {
    select("");
    setRevision(value => value + 1);
  }} />;
  return <section className="placeholder-panel ds-admin-panel" aria-label={roles ? panels.roles : panels.users}>
    {dialog}
    <form className="account-form ds-admin-search" onSubmit={event => {
      event.preventDefault();
      setQuery(search.trim());
      setPage(1);
      setNotice("");
      setRevision(value => value + 1);
    }}>
      <label className="account-field">{roles ? "搜索角色或候选用户" : "搜索用户"}
        <input type="search" maxLength={120} value={search} placeholder="显示名称、DS 邮箱或用户 ID"
          disabled={busy} onChange={event => setSearch(event.target.value)} />
      </label>
      <Button type="submit" disabled={busy}>搜索</Button>
    </form>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!list && !error && <p role="status">正在加载用户…</p>}
    {list && list.users.length === 0 && <p role="status">{query ? "没有匹配的用户。" : "当前没有可显示的用户。"}</p>}
    {list && list.users.length > 0 && <ul className="ds-admin-list">
      {list.users.map(user => <li key={user.id}>
        <div>
          <strong><bdi>{user.displayName || user.id}</bdi></strong>
          <p>{userStatus(user)} · {roleLabels[user.role]}</p>
          {user.displayName && <p><bdi>{user.id}</bdi></p>}
        </div>
        {roles ? user.role !== "super_admin" && <Button type="button" variant="outlined" disabled={busy}
          onClick={() => void changeRole(user)}>{user.role === "user" ? "授予管理员" : "撤销管理员"}</Button>
          : <Button type="button" variant="outlined" aria-label={`查看详情 ${user.displayName || user.id}`}
            onClick={() => select(user.id)}>查看详情</Button>}
      </li>)}
    </ul>}
    {list && (page > 1 || list.hasMore) && <nav className="account-actions" aria-label="用户分页">
      <Button variant="outlined" type="button" disabled={busy || page <= 1} onClick={() => setPage(value => value - 1)}>上一页</Button>
      <span>第 {page} 页</span>
      <Button variant="outlined" type="button" disabled={busy || !list.hasMore} onClick={() => setPage(value => value + 1)}>下一页</Button>
    </nav>}
  </section>;
}

export function Admin() {
  const [session, setSession] = useState<Session>();
  const [setup, setSetup] = useState<Setup>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [panel, setPanel] = useState<Panel>("users");
  const [rechargeContext, setRechargeContext] = useState<string>();
  const context = session?.context;
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setSetup(undefined);
    void adminRequest<Session>("session", { signal: controller.signal }).then(setSession).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof AdminError && failure.result.ownerSetup && failure.result.context && failure.result.username) {
        setSetup({ mode: failure.result.ownerSetup, context: failure.result.context, username: failure.result.username });
      }
      setError(describe(failure));
    });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    if (!context) return;
    const controller = new AbortController();
    void adminRequest("recharge", { context, signal: controller.signal }).then(() => {
      if (!controller.signal.aborted) setRechargeContext(context);
    }).catch(() => {
      if (!controller.signal.aborted) setRechargeContext(undefined);
    });
    return () => controller.abort();
  }, [context]);

  async function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!setup || busy) return;
    const form = event.currentTarget;
    const code = new FormData(form).get("code");
    setBusy(true);
    setError("");
    try {
      setSession(await adminRequest<Session>("bootstrap", { context: setup.context,
        body: setup.mode === "code" ? { code } : {} }));
      setSetup(undefined);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      form.reset();
      setBusy(false);
    }
  }

  if (session) {
    const canRecharge = rechargeContext === session.context;
    const activePanel = panel === "recharge" && !canRecharge ? "users" : panel;
    return <div className="ds-admin">
      <nav className="ds-admin-nav" aria-label="管理后台">
        {(Object.keys(panels) as Panel[]).filter(id => id !== "recharge" || canRecharge).map(id =>
          <Button key={id} type="button" variant={activePanel === id ? "primary" : "outlined"}
            aria-pressed={activePanel === id} onClick={() => setPanel(id)}>{panels[id]}</Button>)}
      </nav>
      {activePanel === "recharge" ? <RechargeAdmin key={session.context} context={session.context} send={adminRequest} />
        : activePanel === "business" ? <BusinessAdmin context={session.context} send={adminRequest}
          financeAllowed={session.role === "super_admin"} exportAllowed={session.finance?.export === true}
          onSupplierBilling={() => setPanel("billing")} />
        : activePanel === "reports" ? <AbuseReportsAdmin context={session.context} send={adminRequest} />
        : activePanel === "billing" ? <SupplierBilling context={session.context} send={adminRequest} />
        : activePanel === "models" ? <DsModelManagement context={session.context} /> : activePanel === "roles" && session.role !== "super_admin"
        ? <p role="status">当前角色为 DS 管理员。角色授予与撤销由超级管理员执行。</p>
        : <UserList key={activePanel} context={session.context} roles={activePanel === "roles"} walletAllowed={session.finance?.wallet === true} />}
    </div>;
  }
  return <section className="placeholder-panel ds-admin-panel" aria-label="管理后台访问">
    {error ? <p role="alert">{error}</p> : !setup && <AdminSkeleton />}
    {setup ? <form className="account-form" onSubmit={event => void bind(event)}>
      <p>当前 Aeris 账号 <strong><bdi>{setup.username}</bdi></strong>。请确认这是你的所有者账户，再绑定 DS 超级管理员。</p>
      {setup.mode === "code" && <label className="account-field">一次性初始化代码
        <input name="code" type="password" required minLength={43} maxLength={43} autoComplete="off" disabled={busy} />
      </label>}
      <div className="account-actions"><Button type="submit" disabled={busy}>
        {busy ? "正在绑定…" : "绑定所有者账户"}</Button></div>
    </form> : error && <div className="account-actions">
      <a href="/account" className="placeholder-back">打开账户中心</a>
      <Button type="button" variant="outlined" onClick={() => setRevision(value => value + 1)}>重新核验</Button>
    </div>}
  </section>;
}
