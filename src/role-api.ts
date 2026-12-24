import { useEffect, useMemo, useState } from "react";
import type { RoleSummary } from "../server/contracts/ds-roles";
import type { ChatPersona } from "../server/contracts/task11-chat";
import { HistoryError, historyFetch, timestampDate } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";

export const builtinRoles = [
  { id: "general", name: "通用助手", description: "均衡解答日常提问、总结与逻辑拆解" },
  { id: "writing", name: "写作助手", description: "润色文本、整理大纲与控制表达风格" },
  { id: "coding", name: "编程助手", description: "排查问题、TypeScript 工程实践与重构" },
] as const;

export type RoleOption = { id: string; name: string; description: string; greeting?: string | null };
export type RoleSessionHandler = (context: string, issue: SessionIssue) => void;
export interface RolePage { roles: RoleSummary[]; defaultRoleRef: string | null; nextCursor: string | null }

const roleErrors: Record<string, string> = {
  AUTHENTICATION_REQUIRED: "请重新登录后管理角色。",
  SESSION_INVALID: "登录已失效，请重新登录。",
  ACCOUNT_CONTEXT_CHANGED: "登录账户已变化，请重试。",
  ROLE_NOT_FOUND: "此角色已不可访问。",
  ROLE_INACTIVE: "此角色已归档或删除。请刷新后确认状态。",
  ROLE_REVISION_CONFLICT: "另一设备已更新角色。请返回角色详情查看最新设定后再编辑。",
  ROLE_IMPORT_DUPLICATE: "相同的角色设定已导入。",
  ROLE_REQUEST_CONFLICT: "请求编号已用于其他内容。请返回后重试。",
  ROLE_LIMIT_REACHED: "已达到角色数量上限。删除闲置角色可释放名额。",
  ROLE_VERSION_LIMIT_REACHED: "已达到该角色的设定版本上限。可以复制为新角色，再进行编辑。",
  ROLE_INPUT_INVALID: "角色资料格式不正确。请检查字段、长度和特殊字符。",
  ROLE_DRAFT_UNAVAILABLE: "暂时无法生成草稿。你可以保留描述并手工创建角色。",
  ROLE_MODEL_UNAVAILABLE: "暂时无法生成草稿。可以稍后再试，也可以手工创建角色。",
  ROLE_MODEL_RESPONSE_INVALID: "这次未生成可用的草稿。你可以重新生成或手工创建角色。",
  ROLE_MODEL_RECONCILIATION_REQUIRED: "暂时无法确认生成结果。你仍可用这段描述手工创建角色。",
  DUPLICATE_REQUEST: "这次生成已受理。若未拿到草稿，你可以手工创建角色。",
  FREE_MONTHLY_LIMIT: "本月免费用量已用完。你仍可手工创建角色。",
  ROLE_MODEL_LIMIT: "暂时达到生成次数上限。你可以手工创建角色或稍后重试。",
  INVALID_REQUEST: "角色资料格式不正确。请检查字段、长度和特殊字符。",
  INVALID_INPUT: "角色资料格式不正确。请检查字段、长度和特殊字符。",
};

export function describeRoleError(failure: unknown, context: string, onSessionIssue: RoleSessionHandler) {
  const code = failure instanceof HistoryError ? failure.message : "";
  if (isSessionIssue(code)) onSessionIssue(context, code);
  return roleErrors[code] ?? (failure instanceof HistoryError && [400, 413, 422].includes(failure.status)
    ? roleErrors.ROLE_INPUT_INVALID : "暂时无法访问角色。请稍后重试。");
}

export function rolePath(path = "", fields: Record<string, string> = {}) {
  const query = new URLSearchParams(fields).toString();
  return "/api/roles" + path + (query ? "?" + query : "");
}

export function personaForRole(ref: string): ChatPersona {
  return builtinRoles.find(({ id }) => id === ref)?.id ?? "general";
}

export function visibleRoleName(role: RoleOption, options: readonly RoleOption[]) {
  return options.some((other) => other.id !== role.id && other.name === role.name)
    ? `${role.name} · ${role.id.slice(-8)}` : role.name;
}

export function roleDate(value: string | number) {
  return timestampDate(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
}

export async function roleFetch<T>(context: string, path: string, init?: RequestInit, timeoutMs?: number) {
  return await (await historyFetch(context, path, init, timeoutMs)).json() as T;
}

interface RoleCatalog {
  context: string;
  roles: RoleSummary[];
  defaultRoleRef: string | null;
  error?: string;
}

export function useRoleCatalog(context: string | undefined, revision: number, onSessionIssue: RoleSessionHandler,
  status: "active" | "all" = "active") {
  const [state, setState] = useState<RoleCatalog>();
  useEffect(() => {
    if (!context) { setState(undefined); return; }
    const account = context;
    let reads: AbortController | undefined;
    let mounted = true;
    async function refresh() {
      if (reads) return;
      const controller = new AbortController();
      reads = controller;
      try {
        const roles = new Map<string, RoleSummary>();
        let defaultRoleRef: string | null = null;
        let cursor: string | null = null;
        do {
          const page: RolePage = await roleFetch(account, rolePath("", { limit: "50",
            ...(status === "all" ? { status } : {}), ...(cursor ? { cursor } : {}) }),
            { signal: controller.signal });
          if (!cursor) defaultRoleRef = page.defaultRoleRef;
          for (const role of page.roles) roles.set(role.id, role);
          if (page.nextCursor === cursor && cursor) throw new Error("Repeated role cursor");
          cursor = page.nextCursor;
        } while (cursor && !controller.signal.aborted);
        if (mounted) setState({ context: account, roles: [...roles.values()], defaultRoleRef });
      } catch (error) {
        if (controller.signal.aborted || !mounted) return;
        const message = describeRoleError(error, account, onSessionIssue);
        setState((previous) => ({ context: account, roles: previous?.context === account ? previous.roles : [],
          defaultRoleRef: previous?.context === account ? previous.defaultRoleRef : null, error: message }));
      } finally {
        if (reads === controller) reads = undefined;
      }
    }
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onFocus);
    return () => {
      mounted = false;
      reads?.abort();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onFocus);
    };
  }, [context, revision, onSessionIssue, status]);
  const current = state?.context === context ? state : undefined;
  const roles = current?.roles;
  const options = useMemo(() => roles ? [...builtinRoles, ...roles] : builtinRoles, [roles]);
  return {
    options,
    defaultRoleRef: current?.defaultRoleRef ?? null,
    loading: Boolean(context && !current),
    error: current?.error,
  };
}
