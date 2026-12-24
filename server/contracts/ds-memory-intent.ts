
export type MemoryIntent =
  | { kind: "create"; content: string }
  | { kind: "list" }
  | { kind: "search" | "delete"; query: string }
  | { kind: "update"; query: string; content: string }
  | { kind: "private"; query: string }
  | { kind: "clear" };

export type MemoryScope = "profile" | "role" | "conversation";

export interface ChatMemoryRequest {
  text: string;
  roleRef: string;
  conversationId: string | null;
  branchId?: string;
  historyRevision?: number;
  scope?: MemoryScope;
  selection?: { id: string; revision: number };
  confirmationToken?: string;
}

export interface ChatMemoryChoice {
  id: string;
  content: string;
  revision: number;
}

export type ChatMemoryReceipt = (
  | { status: "listed"; items: ChatMemoryChoice[] }
  | { status: "choose"; items: ChatMemoryChoice[] }
  | { status: "choose_scope"; scopes?: MemoryScope[] }
  | { status: "confirm_clear"; confirmationToken: string; count: number }
  | { status: "created" | "updated" | "deleted" | "private" | "missing" }
  | { status: "cleared"; count: number }
) & { scope?: MemoryScope };

function phrase(value: string) {
  return value.trim().replace(/^[“"「『]+|[”"」』]+$/gu, "").trim();
}

function plainCommand(input: string) {
  const text = input.trim();
  if (!text || text.length > 1600 || Array.from(text).some(character => character.charCodeAt(0) < 32) || /^[“"「『‘'`>]/u.test(text)) return null;
  return text.replace(/[。！？!?]+$/u, "").trim();
}

/** Only the user's current, plain composer input can be parsed as a command. */
export function parseMemoryIntent(input: string): MemoryIntent | null {
  const plain = plainCommand(input);
  if (plain === null) return null;
  if (/^(?:请)?(?:清除|删除|忘掉|清空)(?:你对我(?:的)?|我的?)?(?:所有|全部)(?:长期|用户)?记忆$/u.test(plain)
    || /^(?:please )?(?:clear|delete|forget) all (?:my )?(?:long[- ]term )?memor(?:y|ies)$/iu.test(plain)) {
    return {kind: "clear"};
  }
  if (/^(?:请)?(?:你(?:现在|还)?记得(?:我|关于我)(?:的)?哪些(?:信息|事情|事|偏好)|看看我的(?:长期)?记忆|查看(?:我的)?(?:所有|全部)?(?:长期)?记忆|你记住了我什么)[吗么]?$/u.test(plain)
    || /^(?:what do you remember about me|(?:please )?(?:list|show) my (?:saved )?memories)$/iu.test(plain)) {
    return {kind: "list"};
  }
  const change = /^(?:请)?把我(?:之前|原来)?(?:关于)?(.+?)的记忆(?:修改为|改成|改为|更新为)(.+)$/u.exec(plain)
    ?? /^(?:please )?(?:update|change) (?:my )?memory (?:about )?(.+?) to (.+)$/iu.exec(plain);
  if (change && phrase(change[1]) && phrase(change[2])) {
    return {kind: "update",query:phrase(change[1]),content:phrase(change[2])};
  }
  const privateIntent = /^(?:请)?不要让其他角色知道(?:关于)?(.+)$/u.exec(plain);
  if (privateIntent) {
    const query = phrase(privateIntent[1]).replace(/的记忆$/u, "");
    return {kind: "private",query:/^(?:这件事(?:情)?|这条记忆|那件事(?:情)?)$/u.test(query) ? "" : query};
  }
  const remove = /^(?:请)?(?:删除|忘掉|移除)(?:我)?关于(.+?)的记忆$/u.exec(plain)
    ?? /^(?:please )?(?:delete|forget|remove) (?:my )?memor(?:y|ies) about (.+)$/iu.exec(plain);
  if (remove && phrase(remove[1])) return {kind: "delete", query:phrase(remove[1])};
  const search = /^(?:请)?(?:查找|搜索|查看)(?:我)?关于(.+?)的记忆$/u.exec(plain)
    ?? /^(?:please )?(?:find|search for|show) (?:my )?memor(?:y|ies) about (.+)$/iu.exec(plain);
  if (search && phrase(search[1])) return {kind: "search", query:phrase(search[1])};
  const save = /^(?:请)?(?:帮我)?记住[：:\s]*(.+)$/u.exec(plain)
    ?? /^(?:please )?(?:remember|save a memory that) (?:that )?(.+)$/iu.exec(plain);
  return save && phrase(save[1]) ? {kind: "create", content:phrase(save[1])} : null;
}

function parseRoleIntent(plain: string): MemoryIntent | null {
  if (/^(?:请)?你(?:还|现在)?记得(?:我们|咱们)(?:之前|过去)?(?:共同经历的|的)?哪些(?:事情|事|约定|经历)$/u.test(plain)) {
    return { kind: "list" };
  }
  if (/^(?:请)?(?:清除|删除|清空)(?:当前|这个|该)角色的?(?:所有|全部)(?:专属|长期)?记忆$/u.test(plain)) {
    return { kind: "clear" };
  }
  const change = /^(?:请)?把(?:我们|咱们)(?:之前|原来)的?(.+?)(?:的记忆)?(?:修改为|修改成|改成|改为|更新为)(.+)$/u.exec(plain);
  if (change && phrase(change[1]) && phrase(change[2])) {
    const query = phrase(change[1]);
    return { kind: "update", query, content: phrase(change[2]) };
  }
  const forget = /^(?:请)?忘掉(?:我们|咱们)(?:之前|原来)?(?:讨论过?|谈过|聊过)?的?(.+)$/u.exec(plain);
  if (forget && phrase(forget[1])) {
    const query = phrase(forget[1]).replace(/^(?:这个|那个|这条|那条)/u, "").replace(/的记忆$/u, "");
    return query ? { kind: "delete", query } : null;
  }
  const general = parseMemoryIntent(plain);
  return general?.kind === "create" && /^(?:我们|咱们)(?:约定|说好|共同经历)/u.test(general.content)
    ? general : null;
}

function parseConversationIntent(plain: string): MemoryIntent | null {
  const location = /^(?:当前|本次|这个|本)(?:故事|聊天|对话|会话)(?:里|中)?/u;
  const scoped = /^(?:请)?(查看|查找|搜索|删除|忘掉|清空|清除)(?:当前|本次|这个|本)(?:故事|聊天|对话|会话)(?:里|中)?(?:的)?(.*)$/u.exec(plain);
  if (scoped) {
    const query = phrase(scoped[2].replace(/^关于/u, "").replace(/的记忆$/u, ""));
    if (/^(?:全部|所有)?记忆$/u.test(query)) {
      if (["清空", "清除", "删除", "忘掉"].includes(scoped[1])) return { kind: "clear" };
      return { kind: "list" };
    }
    if (query) return { kind: ["删除", "忘掉"].includes(scoped[1]) ? "delete" : "search", query };
  }
  const reset = /^(?:请)?把(.+?)(?:修改为|修改成|改成|改为|更新为)(.+)$/u.exec(plain);
  if (reset && location.test(reset[1])) {
    const query = phrase(reset[1].replace(location, "").replace(/^的/u, "").replace(/的记忆$/u, ""));
    const content = phrase(reset[2]);
    if (query && content) return { kind: "update", query, content };
  }
  const save = /^(?:请)?(?:帮我)?记住[，,：:\s]*(.+)$/u.exec(plain);
  if (save && location.test(save[1])) {
    const content = phrase(save[1].replace(location, "").replace(/^的/u, ""));
    if (content) return { kind: "create", content };
  }
  return null;
}

export function classifyMemoryIntent(input: string): { intent: MemoryIntent; scope: MemoryScope | null } | null {
  const plain = plainCommand(input);
  if (!plain) return null;
  const prefix = /^(用户画像|用户记忆|(?:当前)?角色(?:专属|长期)?记忆|(?:当前)?(?:会话|对话|聊天)(?:独立)?记忆)[：:]\s*(.+)$/u.exec(plain);
  if (prefix) {
    const scope = prefix[1].includes("角色") ? "role" : /会话|对话|聊天/u.test(prefix[1]) ? "conversation" : "profile";
    const scopedIntent = scope === "role" ? parseRoleIntent(prefix[2])
      : scope === "conversation" ? parseConversationIntent(prefix[2]) : null;
    const general = parseMemoryIntent(prefix[2]);
    const intent = scope === "conversation" ? scopedIntent ?? general : general ?? scopedIntent;
    return intent ? { intent, scope } : null;
  }
  const conversationIntent = parseConversationIntent(plain);
  if (conversationIntent) return { intent: conversationIntent, scope: "conversation" };
  const roleIntent = parseRoleIntent(plain);
  if (roleIntent) return { intent: roleIntent, scope: "role" };
  const intent = parseMemoryIntent(plain);
  if (!intent) return null;
  const profile = intent.kind === "private" || /^(?:请)?(?:帮我)?记住[：:\s]*我(?!们)/u.test(plain)
    || /我的(?:长期)?记忆|用户画像|关于我(?!们)|(?:你(?:现在|还)?记得我|你记住了我)(?!们)|(?:把我|你对我)(?!们)|\b(?:my|me)\b/iu.test(plain);
  return { intent, scope: profile ? "profile" : null };
}
