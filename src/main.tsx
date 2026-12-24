import { walletText } from "./wallet-locale";
import { AccountDataControls } from "./AccountDataControls";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type MouseEvent } from "react";
import { createRoot } from "react-dom/client";
import { AccountPanel, useAccountState, useAdminEntry } from "./Account";
import { Admission } from "./Admission";
import { useAccountProfile } from "./account-prefetch";
import { AdminSkeleton } from "./AdminSkeleton";
import { DsPrivacyPolicy, dsPrivacyArchivePaths, dsPrivacyPath } from "./DsPrivacyPolicy";
import { DsServicePolicy } from "./DsServicePolicy";
import { commercialPaymentTermsPath, commercialTermsPath } from "../server/contracts/ds-eligibility";
import { Chat, type DraftSession } from "./Chat";
import { ChatHistorySidebar } from "./ChatHistorySidebar";
import { HistoryRetrievalSettings } from "./HistoryRetrievalSettings";
import { CompactMenu } from "./CompactMenu";
import { Button } from "./deepseek-ui/Button";
import { SettingCell, SettingsDialog, SettingsLink, ThemeSetting } from "./deepseek-ui/SettingsDialog";
import { IconDataOutline16, IconFollowsystemOutline16 } from "./deepseek-ui/settings-icons";
import { historyUrlTarget, setHistoryUrl, type HistoryTarget } from "./chat-history-api";
import type { SessionIssue } from "./chat-session";
import { RoleManager, type RoleManagerEntry } from "./RoleManager";
import { visibleRoleName, useRoleCatalog, type RoleOption } from "./role-api";
import { isBuiltinRoleRef } from "../server/contracts/ds-roles";
import type { HistoryAvailability } from "./use-history-detail";
import { useVoicePrivacyConsent } from "./VoicePrivacyNotice";
import {
  IconArrowLeftOutline16, IconChatBubbleOutline16, IconDarkOutline16, IconFolderOutline16, IconLightOutline16, IconMemoryOutline16, IconMenuOutline20,
  IconNewChatOutline20, IconPanelLeftOutline16, IconRoleOutline16, IconScreenOutline16, IconSettingsOutline16, IconUsageOutline16,
  IconUserOutline16, IconWalletOutline16, NewChatIcon,
} from "./icons";
import "./styles.css";
import "./chat.css";
import "./library.css";
import "./tide.css";

const sections = [
  { path: "/account", label: "账户", icon: IconUserOutline16 },
  { path: "/settings/history", label: "聊天管理", icon: IconChatBubbleOutline16 },
  { path: "/wallet", label: walletText("余额", "Wallet", "ウォレット"), icon: IconWalletOutline16 },
  { path: "/usage", label: "用量记录", icon: IconUsageOutline16 },
  { path: "/pricing", label: "DS 价目表", icon: IconUsageOutline16 },
] as const;

const navigationPaths = new Set<string>([
  "/", "/temporary", "/library", "/settings", "/memory", "/role-memory", "/admin", "/account/merge", dsPrivacyPath, ...dsPrivacyArchivePaths,
  commercialTermsPath, commercialPaymentTermsPath, ...sections.map(section => section.path),
]);
const DeepSeekHistoryImport = lazy(async () => ({ default: (await import("./DeepSeekHistoryImport")).DeepSeekHistoryImport }));
// Keep navigation mounted if a route chunk is unavailable offline or after a deployment.
function lazyPage<Props>(load: () => Promise<{ default: ComponentType<Props> }>) {
  return lazy(async () => {
    try {
      return await load();
    } catch {
      return { default: () => <div role="alert">
        <p>页面资源未能载入。请检查连接，或返回聊天。</p>
        <p>重新载入页面会清除未发送的访客草稿。</p>
        <Button type="button" variant="outlined" onClick={() => window.location.reload()}>重新载入页面</Button>
      </div> };
    }
  });
}

const DsProfileMemory = lazyPage(async () => ({ default: (await import("./DsProfileMemory")).DsProfileMemory }));
const DsRoleMemory = lazyPage(async () => ({ default: (await import("./DsRoleMemory")).DsRoleMemory }));
const DsLibrary = lazyPage(() => import("./DsLibrary"));
const Admin = lazyPage(async () => ({ default: (await import("./Admin")).Admin }));
const DsWallet = lazyPage(async () => ({ default: (await import("./DsWallet")).DsWallet }));
const DsUsageReceipts = lazyPage(async () => ({ default: (await import("./DsUsageReceipts")).DsUsageReceipts }));
const DsPriceCatalog = lazyPage(async () => ({ default: (await import("./DsPriceCatalog")).DsPriceCatalog }));
const DsAccountMerge = lazyPage(async () => ({ default: (await import("./DsAccountMerge")).DsAccountMerge }));
const normalizePath = (pathname: string) => pathname.replace(/\/+$/, "") || "/";
const narrowViewport = "(max-width: 767.98px)";
const darkSystemTheme = "(prefers-color-scheme: dark)";
const themeKey = "ds-theme-preference";
const themes = [
  { id: "system", label: "跟随系统", icon: IconScreenOutline16 },
  { id: "light", label: "浅色", icon: IconLightOutline16 },
  { id: "dark", label: "深色", icon: IconDarkOutline16 },
] as const;
type Theme = typeof themes[number]["id"];

function readTheme(): Theme {
  try {
    const value = window.localStorage.getItem(themeKey);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

function useTheme() {
  const [preference, setPreference] = useState(readTheme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(darkSystemTheme).matches);
  useEffect(() => {
    const media = window.matchMedia(darkSystemTheme);
    const syncSystem = () => setSystemDark(media.matches);
    const syncPreference = (event: StorageEvent) => {
      if (event.key === themeKey || event.key === null) setPreference(readTheme());
    };
    syncSystem();
    media.addEventListener("change", syncSystem);
    window.addEventListener("storage", syncPreference);
    return () => {
      media.removeEventListener("change", syncSystem);
      window.removeEventListener("storage", syncPreference);
    };
  }, []);

  const choose = useCallback((theme: Theme) => {
    setPreference(theme);
    try { window.localStorage.setItem(themeKey, theme); } catch { /* The current page retains the choice. */ }
  }, []);
  return { preference, choose, dark: preference === "system" ? systemDark : preference === "dark" };
}

function ThemeShortcut({ theme, onTheme }: { theme: Theme; onTheme: (theme: Theme) => void }) {
  const active = themes.find(option => option.id === theme) ?? themes[0];
  const ActiveIcon = active.icon;
  return <CompactMenu label={"主题，" + active.label} title="切换主题" parentClass="theme-shortcut"
    triggerClass="icon-btn theme-shortcut-trigger" menuClass="theme-shortcut-options" placement="below"
    triggerContent={<ActiveIcon />}>{close =>
      themes.map(({ id, label, icon: Icon }) => <button type="button" key={id} aria-pressed={id === theme}
        onClick={() => { onTheme(id); close(); }}>
        <Icon /><span>{label}</span>
        {id === theme ? <span aria-hidden="true">✓</span> : null}
      </button>)
    }</CompactMenu>;
}

function Settings({ theme, showAdmin, onTheme, voiceConsent, onClose, accountContext, aerisOrigin, onSessionIssue }: {
  accountContext?: string;
  aerisOrigin?: string;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
  theme: Theme;
  showAdmin: boolean;
  onTheme: (theme: Theme) => void;
  voiceConsent: ReturnType<typeof useVoicePrivacyConsent>;
  onClose: () => void;
}) {
  const [voiceRevoked, setVoiceRevoked] = useState(false);
  const appearance = [
    { id: "light", label: "浅色", icon: <IconLightOutline16 /> },
    { id: "dark", label: "深色", icon: <IconDarkOutline16 /> },
    { id: "system", label: "跟随系统", icon: <IconFollowsystemOutline16 /> },
  ] as const;
  return <SettingsDialog onClose={onClose} sections={[
    { value: "general", label: "通用设置", icon: <IconSettingsOutline16 />, content: <>
      <ThemeSetting options={appearance} selected={theme} onSelect={onTheme} />
      {voiceConsent.canRevoke || voiceRevoked ? <SettingCell label="语音隐私"
        status={voiceConsent.error || (voiceRevoked ? "已撤回语音同意。" : undefined)}
        error={Boolean(voiceConsent.error)}
        action={voiceConsent.canRevoke ? <Button variant="outlined" size="m" disabled={voiceConsent.pending} onClick={() => {
          void voiceConsent.revoke().then(revoked => { if (revoked) setVoiceRevoked(true); });
        }}>
          {voiceConsent.pending ? "正在撤回…" : "撤回语音同意"}
        </Button> : null} /> : null}
    </> },
    { value: "data", label: "数据管理", icon: <IconDataOutline16 />, content: <>
      <SettingsLink href="/settings/history" label="聊天管理" icon={<IconChatBubbleOutline16 />} />
      <SettingsLink href="/library" label="资料空间" icon={<IconFolderOutline16 />} />
      <SettingsLink href="/memory" label="用户记忆" icon={<IconMemoryOutline16 />} />
      <SettingsLink href="/role-memory" label="角色专属记忆" icon={<IconRoleOutline16 />} />
      {accountContext ? <AccountDataControls key={accountContext} context={accountContext} aerisOrigin={aerisOrigin}
        onSessionIssue={onSessionIssue} /> : null}
      <SettingsLink href={dsPrivacyPath} label="隐私政策" icon={<IconUserOutline16 />} />
    </> },
    { value: "account", label: "账户", icon: <IconUserOutline16 />, content: <>
      {sections.filter(item => item.path !== "/settings/history").map(({ path, label, icon: Icon }) =>
        <SettingsLink href={path} label={label} icon={<Icon />} key={path} />)}
      {showAdmin ? <SettingsLink href="/admin" label="管理后台" icon={<IconRoleOutline16 />} /> : null}
    </> },
  ]} />;
}

function HistoryManagement({ context, roles, onOpen, onInherit, onSessionIssue }: {
  context: string;
  roles: readonly RoleOption[];
  onOpen: (target: HistoryTarget) => void;
  onInherit: () => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const [availability, setAvailability] = useState<HistoryAvailability>("checking");
  const [revision, setRevision] = useState(0);
  return <>
    <HistoryRetrievalSettings context={context} roles={roles} onSessionIssue={onSessionIssue} />
    <Suspense fallback={null}>
      <DeepSeekHistoryImport context={context} onOpen={onOpen} onInherit={onInherit}
        onChange={() => setRevision(value => value + 1)} onSessionIssue={onSessionIssue} />
    </Suspense>
    <ChatHistorySidebar mode="management" context={context} roles={roles} busy={false} refreshVersion={revision}
      availability={availability} onAvailability={setAvailability} onSelect={onOpen} onSessionIssue={onSessionIssue} />
  </>;
}

function PersonaMenu({ activeRole, options, managing, loading, started, onPick, onManage }: {
  activeRole: { id: string; name?: string; disabled: boolean };
  options: readonly RoleOption[];
  managing: boolean;
  loading: boolean;
  started: boolean;
  onPick: (id: string) => void;
  onManage: (entry: RoleManagerEntry) => void;
}) {
  const name = activeRole.name ?? "角色暂不可用";
  const custom = options.filter(role => !isBuiltinRoleRef(role.id));
  const builtins = options.filter(role => isBuiltinRoleRef(role.id));
  const canEdit = custom.some(role => role.id === activeRole.id);
  const canUseCurrent = options.some(role => role.id === activeRole.id);
  return <CompactMenu
    label={"角色，" + name}
    parentClass="persona-entry"
    triggerClass="persona-trigger"
    placement="below"
    disabled={activeRole.disabled && !managing}
    menuClass="persona-options"
    triggerContent={<><IconRoleOutline16 /><span>{name}</span><i aria-hidden="true" /></>}
  >{close => {
    function manage(entry: RoleManagerEntry) { close(); onManage(entry); }
    function group(label: string, roles: readonly RoleOption[]) {
      return roles.length ? <div className="persona-group" role="group" aria-label={label}>
        <p aria-hidden="true">{label}</p>
        {roles.map(role => <button type="button" key={role.id} disabled={activeRole.disabled} aria-current={role.id === activeRole.id || undefined}
          title={role.description || undefined} onClick={() => { close(); if (role.id !== activeRole.id) onPick(role.id); }}>
          <span>{visibleRoleName(role, options)}</span>
          {role.id === activeRole.id ? <span className="persona-current" aria-hidden="true">✓</span> : null}
        </button>)}
      </div> : null;
    }
    return <>
      {managing ? <div className="persona-actions" role="group" aria-label="角色操作">
        <button type="button" onClick={() => manage({ kind: "create" })}>新建角色</button>
        {canEdit ? <button type="button" onClick={() => manage({ kind: "editor", id: activeRole.id })}>编辑当前角色</button> : null}
        {canUseCurrent && activeRole.name ? <button type="button"
          onClick={() => manage({ kind: "memory", id: activeRole.id, name: activeRole.name! })}>角色专属记忆</button> : null}
        <button type="button" onClick={() => manage({ kind: "inherit", id: canEdit ? activeRole.id : undefined })}>从历史继承</button>
        <button type="button" onClick={() => manage({ kind: "list" })}>角色管理</button>
      </div> : null}
      <p>{loading ? "正在加载角色…" : activeRole.disabled ? "当前暂时无法切换角色"
        : started ? "选择其他角色会开启新对话，当前对话保留原角色。" : "为这次新对话选择一个角色。"}</p>
      {group("我的角色", custom)}
      {group("内置角色", builtins)}
    </>;
  }}</CompactMenu>;
}

/* Chat layout, sidebar hierarchy and collapsed controls adapted from DeepSeek
 * Chat Demo (MIT). Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
function App() {
  const [locationPath, setPath] = useState(() => normalizePath(window.location.pathname));
  const settingsBackground = useRef("/");
  const settingsOpen = locationPath === "/settings";
  const path = settingsOpen ? normalizePath(new URL(settingsBackground.current, window.location.href).pathname) : locationPath;
  const [mobile, setMobile] = useState(() => window.matchMedia(narrowViewport).matches);
  const [menuOpen, setMenuOpen] = useState(false);
  const [siderCollapsed, setSiderCollapsed] = useState(() => {
    try { return localStorage.getItem("ds-history-panel") !== "expanded"; }
    catch { return true; }
  });
  function rememberPanel(collapsed: boolean) {
    setSiderCollapsed(collapsed);
    try { localStorage.setItem("ds-history-panel", collapsed ? "rail" : "expanded"); }
    catch { /* The choice still applies until this page closes. */ }
  }
  const wasSettings = useRef(settingsOpen);
  const [chatVersion, setChatVersion] = useState(0);
  const [historySidebar, setHistorySidebar] = useState<HTMLDivElement | null>(null);
  const [roleSelection, setRoleSelection] = useState<{ key: string; id: string }>();
  const [roleManager, setRoleManager] = useState<{ key: string; entry: RoleManagerEntry }>();
  const [roleRevision, setRoleRevision] = useState(0);
  const [chatActivity, setChatActivity] = useState({ busy: false, started: false });
  const theme = useTheme();
  const [sessionChanging, setSessionChanging] = useState(false);
  const isTemporary = path === "/temporary";
  const isChat = path === "/" || isTemporary;
  const isAdmin = path === "/admin";
  const isMerge = path === "/account/merge";
  const isHistoryManagement = path === "/settings/history";
  const isLibrary = path === "/library";
  const isUsage = path === "/usage";
  const isWallet = path === "/wallet";
  const isPricing = path === "/pricing";
  const isRoleMemory = path === "/role-memory";
  const isMemory = path === "/memory" || isRoleMemory;
  const memoryTitle = isRoleMemory ? "角色专属记忆" : "用户记忆";
  const isPrivacy = path === dsPrivacyPath || dsPrivacyArchivePaths.includes(path);
  const isServicePolicy = path === commercialTermsPath || path === commercialPaymentTermsPath;
  const fromSettings = isHistoryManagement || isMemory || isPrivacy || isUsage || isPricing || isWallet;
  const headerTitleOnMobile = isWallet || isUsage || isMerge || isPrivacy || isHistoryManagement || isAdmin;
  const section = sections.find(item => item.path === path);
  const title = settingsOpen ? "设置" : isTemporary ? "临时聊天" : isChat ? "聊天" : isAdmin ? "管理后台" : isMerge ? "合户执行与状态" :
    isPrivacy ? "隐私政策" : isServicePolicy ? path === commercialTermsPath ? "用户服务协议" : "付款条款"
      : isMemory ? memoryTitle : isLibrary ? "资料空间" : section?.label ?? "页面不存在";

  const { session: account, invalidate, retry } = useAccountState(isChat);
  const accountContext = !sessionChanging && account.status === "authenticated" && !account.admissionRequired ? account.accountContext : undefined;
  const aerisOrigin = accountContext && account.status === "authenticated" ? account.aerisOrigin : undefined;
  const voiceConsent = useVoicePrivacyConsent(accountContext, settingsOpen ? "settings" : isChat ? "chat" : undefined);
  const accountKey = accountContext && account.status === "authenticated" ? [account.userId, accountContext].join(":") : "guest";
  // Resolving a guest session must not remount the editor while someone is typing.
  const editorKey = !isTemporary && account.status === "loading" ? "signed_out" : account.status;
  // Only survive same-tab navigation within one identity. Never put drafts in history or storage.
  const drafts = useMemo<DraftSession>(() => ({}), [accountKey, account.status, isTemporary]);
  const roleCatalog = useRoleCatalog(accountContext, roleRevision, invalidate);
  const readProfile = useAccountProfile(accountContext, invalidate);
  const showAdmin = useAdminEntry(accountContext);
  const roleId = roleSelection?.key === accountKey ? roleSelection.id : roleCatalog.defaultRoleRef ?? "general";
  const reportChatActivity = useCallback((busy: boolean, started: boolean) => {
    setChatActivity((previous) => previous.busy === busy && previous.started === started ? previous : { busy, started });
  }, []);

  const sidebar = useRef<HTMLElement>(null);
  const sidebarContent = useRef<HTMLDivElement>(null);
  const sidebarRail = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const collapseButton = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const drawerOpen = mobile && menuOpen;
  const sidebarInert = mobile ? !menuOpen : siderCollapsed;
  const collapsedRail = !mobile && siderCollapsed;

  useLayoutEffect(() => {
    const content = main.current;
    if (!content || !mobile || !isChat) return;
    const viewport = window.visualViewport;
    const resize = () => {
      // Mobile keyboards may shrink only the visual viewport. Leave pinch zoom alone.
      const visible = viewport?.scale === 1 ? viewport : undefined;
      const height = visible?.height ?? window.innerHeight;
      content.toggleAttribute("data-short-chat", height <= 560);
      content.style.height = visible ? height + "px" : "";
      content.style.top = visible ? visible.offsetTop + "px" : "";
    };
    resize();
    window.addEventListener("resize", resize);
    viewport?.addEventListener("resize", resize);
    viewport?.addEventListener("scroll", resize);
    return () => {
      window.removeEventListener("resize", resize);
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      content.removeAttribute("data-short-chat");
      content.style.height = "";
      content.style.top = "";
    };
  }, [mobile, isChat]);

  useEffect(() => {
    const query = window.matchMedia(narrowViewport);
    const update = () => { setMobile(query.matches); setMenuOpen(false); };
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    if (sidebar.current) sidebar.current.inert = mobile && !menuOpen;
    if (sidebarContent.current) sidebarContent.current.inert = sidebarInert;
    if (sidebarRail.current) sidebarRail.current.inert = !collapsedRail;
    if (main.current) main.current.inert = drawerOpen;
    if (!drawerOpen) return;
    collapseButton.current?.focus({ preventScroll: true });
    if (sidebar.current?.contains(document.activeElement)) return;
    const frame = window.requestAnimationFrame(() => {
      if (!sidebar.current?.contains(document.activeElement)) collapseButton.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [mobile, menuOpen, sidebarInert, drawerOpen, collapsedRail]);

  useEffect(() => {
    setRoleSelection((previous) => previous?.key === accountKey ? previous : undefined);
    setRoleManager((previous) => previous?.key === accountKey ? previous : undefined);
  }, [accountKey]);

  useEffect(() => {
    function followLocation() {
      const next = normalizePath(window.location.pathname);
      setPath(next);
      setMenuOpen(false);
      if (!settingsOpen && next === "/" && (historyUrlTarget() || drafts.guest?.target)) setChatVersion((version) => version + 1);
    }
    window.addEventListener("popstate", followLocation);
    window.addEventListener("hashchange", followLocation);
    return () => {
      window.removeEventListener("popstate", followLocation);
      window.removeEventListener("hashchange", followLocation);
    };
  }, [settingsOpen, drafts]);

  useEffect(() => { document.title = title + " · DS"; }, [title]);
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme.dark ? "dark" : "light"; }, [theme.dark]);

  const closeMobileDrawer = useCallback((restoreFocus = false) => {
    setMenuOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => menuButton.current?.focus({ preventScroll: true }));
  }, []);

  useLayoutEffect(() => {
    if (!drawerOpen) return;
    function dismiss(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape" || event.repeat
        || document.querySelector("dialog[open], .compact-menu[data-open]")) return;
      event.preventDefault();
      closeMobileDrawer(true);
    }
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [drawerOpen, closeMobileDrawer]);

  const onHistoryOpen = useCallback(() => {
    if (!drawerOpen) return;
    closeMobileDrawer();
    window.requestAnimationFrame(() => main.current?.focus());
  }, [drawerOpen, closeMobileDrawer]);

  function navigate(url: URL) {
    setMenuOpen(false);
    const next = normalizePath(url.pathname);
    if (next === "/settings") {
      if (!settingsOpen) {
        settingsBackground.current = window.location.pathname + window.location.search + window.location.hash;
        window.history.pushState({ dsSettings: true }, "", url.pathname + url.search + url.hash);
      }
      setPath(next);
      return;
    }
    setRoleManager(undefined);
    setChatActivity({ busy: false, started: false });
    if (url.href !== window.location.href) window.history.pushState(null, "", url.pathname + url.search + url.hash);
    setPath(next);
    window.requestAnimationFrame(() => main.current?.focus());
  }

  function closeSettings() {
    if (window.history.state?.dsSettings) window.history.back();
    else navigate(new URL(settingsBackground.current, window.location.href));
  }

  function interceptNavigation(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
    if (!anchor || anchor.target || anchor.hasAttribute("download") || anchor.getAttribute("href")?.startsWith("#")) return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin || !navigationPaths.has(normalizePath(url.pathname))) return;
    event.preventDefault();
    if (sessionChanging) return;
    if (isChat && url.pathname === "/" && !url.hash) openNewChat();
    else navigate(url);
  }

  function openNewChat(roleOverride?: string, alwaysNew = true) {
    if (isChat && chatActivity.busy) return;
    const restart = isChat && !isTemporary && (alwaysNew || chatActivity.started);
    if ((restart || isTemporary) && drafts.prepareNew?.() === false) return;
    if (!isChat && drafts.guest) {
      if (!window.confirm("开启新对话会清除访客草稿。仍要继续吗？")) return;
      drafts.guest = undefined;
    }
    setRoleSelection(roleOverride ? { key: accountKey, id: roleOverride } : undefined);
    if (!isChat || isTemporary) { navigate(new URL("/", window.location.href)); return; }
    setHistoryUrl();
    if (restart) setChatVersion((version) => version + 1);
    if (drawerOpen) {
      closeMobileDrawer();
      window.requestAnimationFrame(() => main.current?.focus());
    }
  }

  function openRoleChat(id: string) {
    if (chatActivity.busy) return;
    setRoleManager(undefined);
    openNewChat(id);
    window.requestAnimationFrame(() => main.current?.focus());
  }

  function openRelatedChat(id: string, branchId?: string, messageId?: string) {
    if (chatActivity.busy) return;
    if (!isChat) { openManagedChat({ id, branchId, messageId }); return; }
    setRoleManager(undefined);
    closeMobileDrawer();
    setHistoryUrl({ id, branchId, messageId });
    setChatVersion((version) => version + 1);
    window.requestAnimationFrame(() => main.current?.focus());
  }

  function openManagedChat(target: HistoryTarget) {
    navigate(new URL("/", window.location.href));
    setHistoryUrl(target);
  }

  useLayoutEffect(() => {
    const closed = wasSettings.current && !settingsOpen;
    wasSettings.current = settingsOpen;
    if (!closed || window.location.pathname !== new URL(settingsBackground.current, window.location.href).pathname) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector("dialog[open]")) return;
      const trigger = (collapsedRail ? sidebarRail : sidebarContent).current?.querySelector<HTMLElement>('a[href="/settings"]');
      (mobile ? menuButton.current : trigger ?? main.current)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [settingsOpen, mobile, collapsedRail]);

  function collapse() {
    if (mobile) { closeMobileDrawer(true); return; }
    rememberPanel(true);
    window.requestAnimationFrame(() => expandButton.current?.focus());
  }

  if (account.status === "authenticated" && account.admissionRequired && !isPrivacy && !isServicePolicy) {
    return <div className="workspace" data-theme={theme.dark ? "dark" : "light"}>
      <Admission key={account.accountContext} session={account} onReady={retry} onSessionIssue={invalidate} />
    </div>;
  }

  return (
    <div className="workspace" data-theme={theme.dark ? "dark" : "light"} onClick={interceptNavigation}>
      <a className="skip-link" href="#main-content" hidden={drawerOpen}>跳到主要内容</a>
      <button type="button" className="drawer-mask" data-open={drawerOpen || undefined}
        aria-label="关闭侧边栏" tabIndex={-1} onClick={() => closeMobileDrawer(true)} />

      <aside className="sidebar" ref={sidebar} id="sidebar" data-open={drawerOpen || undefined}
        data-collapsed={collapsedRail || undefined} aria-hidden={mobile && !drawerOpen || undefined} aria-label="对话侧边栏">
        <div className="sider-content" ref={sidebarContent} aria-hidden={sidebarInert || undefined}>
          <div className="sider-top">
            <a className="brand" href="/" title="DS 对话">
              <span className="brand-mark" aria-hidden="true"><img className="brand-monogram" src="/brand/aeris-30.png" srcSet="/brand/aeris-60.png 2x, /brand/aeris-90.png 3x" width="30" height="24" alt="" /></span>
              <span className="brand-title">DS 对话</span>
            </a>
            <button type="button" className="icon-btn" ref={collapseButton}
              aria-label={drawerOpen ? "关闭侧边栏" : "收起侧边栏"} onClick={collapse}><IconPanelLeftOutline16 /></button>
          </div>
          <button type="button" className="new-chat-btn" disabled={isChat && chatActivity.busy} onClick={() => openNewChat()}>
            <NewChatIcon /><span>开启新对话</span>
          </button>
          <a className="new-chat-btn sider-library" href="/library" aria-current={isLibrary ? "page" : undefined}>
            <IconFolderOutline16 /><span>资料空间</span>
          </a>
          <div className="sider-list-wrap" ref={setHistorySidebar} />
          <div className="sider-bottom">
            <a className="icon-btn size-xl" href="/settings" aria-label="设置" title="设置"
              aria-current={settingsOpen ? "page" : undefined}><IconSettingsOutline16 /></a>
          </div>
        </div>
        <div className="sider-rail" ref={sidebarRail} aria-hidden={!collapsedRail || undefined}>
          <a className="tide-brand" href="/" aria-label="DS 对话">DS</a>
          <button type="button" className="icon-btn size-xl" ref={expandButton} aria-label="展开侧边栏，查看历史" title="展开侧边栏"
            aria-controls="sidebar" aria-expanded={false} onClick={() => {
              rememberPanel(false);
              window.requestAnimationFrame(() => collapseButton.current?.focus());
            }}><IconPanelLeftOutline16 /><span>历史</span></button>
          <button type="button" className="icon-btn size-xl" aria-label="开启新对话"
            disabled={isChat && chatActivity.busy} onClick={() => openNewChat()}><NewChatIcon /><span>新对话</span></button>
          <div className="sider-rail-tools">
            <a className="icon-btn size-xl" href="/library" aria-label="资料空间" title="资料空间"
              aria-current={isLibrary ? "page" : undefined}><IconFolderOutline16 /><span>资料</span></a>
            <a className="icon-btn size-xl" href="/settings" aria-label="设置" title="设置"><IconSettingsOutline16 /><span>设置</span></a>
          </div>
        </div>
      </aside>

      <main id="main-content" className="main" ref={main} tabIndex={-1}
        data-mobile-route-title={headerTitleOnMobile ? "" : undefined}>
        <header className="mobile-header">
          <button type="button" className="icon-btn size-xl" ref={menuButton} aria-controls="sidebar"
            aria-expanded={drawerOpen} aria-label="打开侧边栏" onClick={() => setMenuOpen(true)}><IconMenuOutline20 /></button>
          <span className="mobile-header-title" aria-hidden={headerTitleOnMobile || undefined}>
            {isChat && !isTemporary ? "DS 对话" : title}</span>
        </header>

        {isChat ? <Chat
          key={accountKey + ":" + editorKey + ":" + path + ":" + chatVersion}
          drafts={drafts}
          onUndoRole={id => setRoleSelection({ key: accountKey, id })}
          accountStatus={account.status}
          accountContext={accountContext}
          accountUserId={account.status === "authenticated" ? account.userId : undefined}
          temporary={isTemporary}
          onToggleTemporary={() => navigate(new URL(isTemporary ? "/" : "/temporary", window.location.href))}
          onOpenSavedChat={openManagedChat}
          voiceConsent={voiceConsent}
          onSessionIssue={invalidate}
          draftRoleRef={isTemporary ? "general" : roleId}
          roleOptions={roleCatalog.options}
          defaultRoleLoading={!isTemporary && roleCatalog.loading && !roleSelection}
          roleRevision={roleRevision}
          renderHeaderActions={(activeRole, memoryButton, temporaryButton) => <div className="chat-header-role-tools">
            {isTemporary ? null : <PersonaMenu activeRole={activeRole} options={roleCatalog.options} managing={Boolean(accountContext)}
              loading={roleCatalog.loading} started={chatActivity.started} onPick={id => openNewChat(id, false)}
              onManage={entry => setRoleManager({ key: accountKey, entry })} />}
            <ThemeShortcut theme={theme.preference} onTheme={theme.choose} />
            <button type="button" className="icon-btn header-new-chat" aria-label="快速新建对话" title="快速新建对话"
              disabled={chatActivity.busy || activeRole.disabled} onClick={() => {
                const role = roleCatalog.options.find(option => option.id === activeRole.id);
                openNewChat(role?.id);
                window.requestAnimationFrame(() => main.current?.querySelector<HTMLTextAreaElement>("#draft")?.focus());
              }}><IconNewChatOutline20 /></button>
            {memoryButton}
            {temporaryButton}
          </div>}
          onActivity={reportChatActivity}
          siderCollapsed={siderCollapsed}
          historySidebar={historySidebar}
          onHistoryOpen={onHistoryOpen} />
          : isLibrary ? accountContext
            ? <Suspense fallback={<p className="library-route-status" role="status">正在打开资料空间…</p>}>
              <DsLibrary key={accountKey} context={accountContext} onSessionIssue={invalidate}
                onStartChat={() => navigate(new URL("/", window.location.href))} />
            </Suspense>
            : <section className="library-route-status" aria-labelledby="library-route-title">
              <a className="placeholder-back" href="/"><IconArrowLeftOutline16 />返回聊天</a>
              <h1 id="library-route-title">资料空间</h1>
              {account.status === "loading" || sessionChanging ? <p role="status">正在核验登录状态…</p>
                : <><p>在这里查找和管理自己保存的文件。</p><a href="/account">登录后打开资料空间</a></>}
            </section>
            : <div className="placeholder-scroll page-scroll" key={path}>
            <section className={"placeholder-card" + (isAdmin ? " ds-admin-page" : "")} aria-labelledby="route-title">
              <div className="route-back-links">
                <a className="placeholder-back" href={isMerge ? "/account" : fromSettings ? "/settings" : "/"}>
                  <IconArrowLeftOutline16 /><span>{isMerge ? "返回账户中心" : fromSettings ? "返回设置" : "返回聊天"}</span>
                </a>
                {path !== "/settings" && !fromSettings ? <a className="placeholder-back" href="/settings"><IconSettingsOutline16 />设置</a> : null}
              </div>
              <div className="placeholder-head"><h1 id="route-title">{title}</h1></div>
              {path === "/account" && drafts.guest ? <p className="placeholder-desc">
                返回原聊天可继续编辑。登录成功或刷新后，访客草稿将清除。
              </p> : null}
              <Suspense fallback={<p role="status">正在打开{title}…</p>}>
                {isPrivacy ? <DsPrivacyPolicy path={path} />
                  : isServicePolicy ? <DsServicePolicy payment={path === commercialPaymentTermsPath} />
                  : isPricing ? <DsPriceCatalog />
                  : isHistoryManagement || isMemory || isUsage || isWallet ? accountContext
                    ? isWallet ? <DsWallet key={accountKey} context={accountContext} onSessionIssue={invalidate} />
                      : isUsage ? <><a className="placeholder-back" href="/wallet"><IconWalletOutline16 />{walletText("钱包余额", "Wallet balance", "ウォレット残高")}</a>
                        <DsUsageReceipts key={accountKey} context={accountContext} onSessionIssue={invalidate} /></>
                      : isMemory ? <Suspense fallback={<p role="status">正在打开{memoryTitle}…</p>}>
                      {isRoleMemory ? <DsRoleMemory key={accountKey} context={accountContext} onSessionIssue={invalidate} />
                        : <DsProfileMemory key={accountKey} context={accountContext} roles={roleCatalog.options} onSessionIssue={invalidate} />}
                    </Suspense> : <HistoryManagement key={accountKey} context={accountContext} roles={roleCatalog.options} onOpen={openManagedChat}
                      onInherit={() => setRoleManager({ key: accountKey, entry: { kind: "inherit" } })} onSessionIssue={invalidate} />
                    : account.status === "loading" || sessionChanging ? <div aria-busy="true">
                      <p role="status">正在核验当前会话…</p>
                      <div className="skeleton-line" aria-hidden="true" />
                    </div> : account.status === "unavailable" ? <div>
                      <p role="alert">暂时无法核验当前会话。</p>
                      <button type="button" className="control-button" onClick={retry}>重试账户会话</button>
                    </div> : <p><a href="/account">{isWallet ? walletText("登录后查看钱包余额", "Sign in to view your wallet", "ログインして残高を確認") : isUsage ? "登录后查看用量记录"
                      : "登录后管理" + (isMemory ? memoryTitle : "对话历史")}</a></p>
                  : path === "/account" ? <AccountPanel key={account.status === "authenticated" ? account.accountContext : "account"}
                    session={account} showAdmin={showAdmin} readProfile={readProfile} onSessionTransition={setSessionChanging} onRetry={retry} />
                    : isAdmin ? accountContext
                      ? <Admin key={accountKey} />
                      : sessionChanging || account.status === "loading"
                        ? <AdminSkeleton message="正在核验当前会话…" />
                        : <section className="ds-admin-panel" aria-label="管理后台访问">
                          {account.status === "unavailable" ? <p role="alert">暂时无法核验当前会话。</p>
                            : <p>请在账户中心登录后打开管理后台。</p>}
                          <div className="account-actions">
                            <a href="/account" className="placeholder-back">打开账户中心</a>
                            {account.status === "unavailable" ? <button className="account-action" type="button"
                              onClick={retry}>重新核验</button> : null}
                          </div>
                        </section>
                      : isMerge ? account.status === "authenticated"
                        ? account.ownershipAvailable === false ? <p role="status">合户暂未开放。</p>
                          : <DsAccountMerge key={account.userId + ":" + account.accountContext} userId={account.userId} />
                        : account.status === "loading" ? <div aria-busy="true">
                          <p role="status">正在核验当前会话…</p><div className="skeleton-line" aria-hidden="true" />
                        </div> : <p role="status">请在账户中心登录后查看。</p>
                        : <p className="placeholder-desc">
                          请从设置打开可用页面。
                        </p>}
              </Suspense>
            </section>
          </div>}
      </main>
      {settingsOpen ? <Settings key={accountKey} theme={theme.preference} showAdmin={showAdmin}
        onTheme={theme.choose} voiceConsent={voiceConsent} onClose={closeSettings} accountContext={accountContext}
        aerisOrigin={aerisOrigin} onSessionIssue={invalidate} /> : null}
      {(isChat || isHistoryManagement) && accountContext && roleManager?.key === accountKey ? <RoleManager key={accountKey} context={accountContext}
        entry={roleManager.entry} options={roleCatalog.options} defaultRoleRef={roleCatalog.defaultRoleRef} chatBusy={chatActivity.busy}
        onClose={() => setRoleManager(undefined)} onChange={() => setRoleRevision((value) => value + 1)}
        onStart={openRoleChat} onOpenChat={openRelatedChat} onSessionIssue={invalidate} /> : null}
    </div>
  );
}

const root = document.querySelector("#app");
if (!root) throw new Error("Missing app root");
createRoot(root).render(<App />);
