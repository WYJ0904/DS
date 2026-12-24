import type { HistoryRetrievalReference } from "../server/contracts/ds-history-retrieval";
import type { ChatModel } from "../server/contracts/ds-models";
import type { HistoryImportedMessage } from "../server/contracts/ds-history";
import type { ChatFile } from "../server/contracts/ds-files";
import type { SearchPhase, ChatWebCall, ChatWebEvidence, ChatWebMode } from "../server/contracts/ds-tools";
import { chatStorageTextBytes, type ChatPersona, type ChatStreamEvent, type ChatTurn, type ThinkingChoice, type OpenAIReasoningMode } from "../server/contracts/task11-chat";

const encoder = new TextEncoder();

export function browserTimeZone(): string | undefined {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export type SessionIssue = "AUTHENTICATION_REQUIRED" | "SESSION_INVALID" | "ACCOUNT_CONTEXT_CHANGED";
export interface FreeMonthlyUsage {
  month: string;
  timeZone: string;
  questions: number;
  tokens: number;
  questionLimit: number;
  tokenLimit: number;
}
export function isSessionIssue(code: string): code is SessionIssue {
  return code === "AUTHENTICATION_REQUIRED" || code === "SESSION_INVALID" || code === "ACCOUNT_CONTEXT_CHANGED";
}

export const errorMessages: Record<string, string> = {
  AUTHENTICATION_REQUIRED: "请先登录。",
  SESSION_INVALID: "会话已失效，请重新登录。",
  ACCOUNT_CONTEXT_CHANGED: "当前登录会话已切换，正在重新确认。",
  AUTH_UNAVAILABLE: "登录服务暂不可用，请稍后重试。",
  ELIGIBILITY_REQUIRED: "请先到账户中心完成 DS 使用资格确认。",
  CLAIM_REQUIRED: "请在账户中心的「DS 准入」中点击「申请 DS 准入」。",
  CHAT_DISABLED: "聊天暂时关闭。",
  CHAT_UNAVAILABLE: "聊天服务暂不可用，请稍后重试。",
  MODEL_UNAVAILABLE: "此模型已不可用或未向你的账户开放。请选择其他模型。",
  MODEL_DISABLED: "此模型已停用。请选择其他模型。",
  MODEL_CHAT_UNSUPPORTED: "此模型当前聊天暂未适配。请选择其他模型。",
  OPENAI_PRICE_UNVERIFIED: "此 OpenAI 模型的价格尚未核验。",
  OPENAI_PRICE_BELOW_REVIEWED_MINIMUM: "OpenAI 价格低于当前核对的官方标准档位。",
  OPENAI_BUDGET_UNVERIFIED: "本期 GPT 赠额尚未到账或核验，请稍后再试。",
  OPENAI_BUDGET_PERIOD_UNAVAILABLE: "本期 GPT 赠额已用完，请在下期赠额到账后再试。",
  OPENAI_REQUEST_BUDGET_EXCEEDED: "预计费用超过 OpenAI 单次上限。",
  OPENAI_DAILY_BUDGET_EXCEEDED: "OpenAI 今日预算不足。",
  OPENAI_MONTHLY_BUDGET_EXCEEDED: "OpenAI 本周期预算不足。",
  OPENAI_GIFT_BUDGET_EXCEEDED: "本期 GPT 赠额已用完，请在下期赠额到账后再试。",
  OPENAI_BUDGET_CLOSING: "本期 GPT 赠额即将到期，剩余时间不足以完成本次请求。",
  OPENAI_BUDGET_HELD: "GPT 赠额正在预占或等待结算，请稍后再试。",
  OPENAI_CALL_FAILED: "GPT 调用失败，请稍后重试。",
  OPENAI_CONCURRENT_LIMIT: "OpenAI 生成并发已达上限。",
  OPENAI_BUDGET_CHANGED: "OpenAI 预算配置已更新，请刷新后再发送。",
  OPENAI_DISPATCH_UNAVAILABLE: "本次 OpenAI 请求未通过最新的权限或预算校验。",
  OPENAI_CONTEXT_LIMIT: "OpenAI 请求超出核定的上下文限制。",
  INPUT_LIMIT: "消息超出输入上限，请缩短后再发送。",
  GENERATION_LIMIT: "聊天请求暂时受限。请稍后重试。",
  GENERATION_RATE_LIMIT: "聊天发送频率过高。",
  GENERATION_IN_PROGRESS: "此账户已有回复正在生成。",
  GENERATION_BUSY: "聊天服务繁忙。",
  FREE_MONTHLY_LIMIT: "本月免费额度已用完。",
  WALLET_AUTHORIZATION_REQUIRED: "请先在余额页面授权钱包消费。",
  WALLET_QUOTE_REQUIRED: "请确认本次钱包消费的报价后再发送。",
  WALLET_BALANCE_INSUFFICIENT: "可用于本次消费的余额不足。",
  WALLET_BUDGET_INSUFFICIENT: "本次消费超过剩余总预算。",
  FREE_CHAT_UNAVAILABLE: "免费聊天暂不可用。",
  PAID_CHAT_UNAVAILABLE: "当前账户无法使用此模型设置。",
  GENERATION_TIMEOUT: "生成超时。已收到的内容保留在这里。",
  DUPLICATE_REQUEST: "这条请求已经提交。",
  ROLE_UNAVAILABLE: "此角色已不可用。请选择角色开启新对话。",
  ROLE_CONFLICT: "角色设定刚在另一设备更新。请确认后重新发送。",
  NETWORK_ERROR: "连接失败，请检查网络。消息仍在此对话中。",
  THINKING_CAPABILITY_CHANGED: "此模型的思考设置已更新。请确认当前选项后重试。",
  THINKING_UNSUPPORTED: "此模型不接受该思考设置。请查看当前允许的选项。",
  WEB_TOOLS_NOT_ALLOWED: "你的账户暂未开放联网工具。",
  WEB_TOOLS_UNAVAILABLE: "联网工具暂不可用。可以关闭联网后发送。",
  WEB_TOOLS_UNSUPPORTED: "当前模型不支持所选联网模式。",
  WEB_READ_URL_REQUIRED: "请在本条消息中加入一个公开的 HTTP 或 HTTPS 链接。",
  WEB_READ_URL_UNSAFE: "联网工具只接受使用公开域名且不含凭据的 HTTP 或 HTTPS 链接。",
  WEB_READ_LIMIT: "每次最多读取 4 个链接。请分开发送。",
  WEB_READ_URL_LIMIT: "请在本条消息中只保留一个允许读取的链接。",
  WEB_SEARCH_QUERY_REQUIRED: "这次想查什么？请补充人物、事件或产品。",
  WEB_SEARCH_SETTING_CHANGED: "智能搜索刚刚关闭。可以重新发送当前消息。",
  WEB_PRIVATE_INPUT: "检索内容包含可能的凭据或内部地址。请移除这些内容后再开启联网。",
  CONTEXT_LIMIT: "当前消息没有足够空间加入检索结果。请缩短消息或关闭联网。",
  WEB_STANDALONE_BUDGET_REACHED: "独立联网服务已达到使用预算，可关闭联网后继续聊天。",
  WEB_STANDALONE_ALREADY_DISPATCHED: "已提交此联网请求。请查看对话中的状态。",
  WEB_STANDALONE_TIMEOUT: "独立联网服务响应超时，请稍后再试。",
  WEB_STANDALONE_UNAVAILABLE: "独立联网服务暂不可用，可关闭联网后继续聊天。",
  WEB_STANDALONE_EMPTY: "没有找到可用的网页。请换个链接或关键词。",
  WEB_STANDALONE_INVALID_RESPONSE: "独立联网服务返回了无法校验的结果。",
  WEB_STANDALONE_AUDIT_UNAVAILABLE: "暂时无法核验联网用量，已停止此请求。",
  WEB_TOOL_RECONCILIATION_REQUIRED: "本次联网用量待核对，系统不会自动重复请求。",
  authorization_required: "本次工具调用缺少有效授权。",
  balance_insufficient: "工具供应商的可用余额不足，请稍后再试。",
  budget_insufficient: "工具预算不足，未发起新的请求。",
  PLATFORM_TOOLS_UNAVAILABLE: "统一工具暂不可用。可以移除附件或关闭智能搜索后继续聊天。",
  PLATFORM_TOOL_BUDGET_UNAVAILABLE: "暂时无法完成本次工具调用的余额预留，请稍后重试。",
  wallet_unavailable: "暂时无法核验工具供应商余额，请稍后重试。",
  DEEPSEEK_BALANCE_UNAVAILABLE: "暂时无法连接 DeepSeek 核验余额，请稍后重试。",
  DEEPSEEK_BALANCE_INVALID: "无法确认 DeepSeek 返回的余额信息，请稍后重试。",
  DEEPSEEK_BALANCE_INSUFFICIENT: "DeepSeek 当前可用余额不足，请稍后重试。",
  ADMIN_TOOL_SELF_TEST_UNAVAILABLE: "当前管理员真实工具自测尚未配置或已关闭。",
  PRICE_UNVERIFIED: "工具价格尚未核验，未发起新的请求。",
  BILLING_NOT_READY: "付费工具暂未开放。",
  GEMINI_GROUNDING_UNVERIFIED: "无法验证 Gemini 的网页来源，生成已停止。可关闭联网后重新发送。",
  FILE_UNAVAILABLE: "选定附件已不可用。请检查附件状态后重试。",
  FILE_CONTEXT_UNAVAILABLE: "该附件无法用于当前模型。旧附件可在原模型使用，或重新上传。",
  FILE_DISABLED: "当前账户或模型暂未开放文件分析。",
  FILE_IMAGE_ANALYSIS_UNAVAILABLE: "图片可以暂存。当前环境尚未开放图片分析。",
  VIDEO_ANALYSIS_UNAVAILABLE: "视频可以暂存。当前环境尚未开放视频分析。",
  FILE_LIMIT: "部分附件未能加入消息。",
  FILE_CONTEXT_LIMIT: "附件与当前消息合计超出分析上下文。请减少附件或缩短消息。",
  FILE_TEXT_LIMIT: "选定的 Flash 文本附件合计超出当前模型的文本输入限制。请减少附件。",
  RETRY_TARGET_UNAVAILABLE: "此前的服务器请求无法关联。再次点击重新生成可发起新请求。",
  PROVIDER_QUOTA: "模型供应商配额不足或请求过多。",
  PROVIDER_KEY_INVALID: "模型连接的凭据失效，请联系 DS 管理员。",
  PROVIDER_DENIED: "模型供应商拒绝了请求。",
  PROVIDER_MODEL_UNAVAILABLE: "供应商暂不提供此模型。",
  PROVIDER_CONTENT_BLOCKED: "模型供应商拦截了这条内容。",
  PROVIDER_STREAM_INTERRUPTED: "回复传输中断。已收到的内容保留在这里。",
  PROVIDER_EMPTY_RESPONSE: "没有生成回复，请重试。",
  PROVIDER_TRUNCATED_NO_ANSWER: "没有生成回复，请重试。",
  PROVIDER_UNAVAILABLE: "模型供应商暂不可用。",
  PROVIDER_REDIRECT: "模型供应商返回了意外的重定向。",
  PROVIDER_OUTPUT_LIMIT: "回复超出输出上限，已停止生成。",
  PROVIDER_INVALID_RESPONSE: "供应商返回的回复格式无效。",
  PROVIDER_GENERATION_INCOMPLETE: "供应商提前结束了生成。",
  PROVIDER_REQUEST_FAILED: "供应商未能处理这条消息。",
};

export type AttemptState = "sending" | "waiting" | "thinking" | "writing" | "stopping" | "done" | "length" | "stopped" | "interrupted" | "timeout" | "uncertain" | "error";

const technicalLimits = new Set(["GENERATION_RATE_LIMIT", "GENERATION_IN_PROGRESS", "GENERATION_BUSY"]);

export function generationErrorText(code: string, retryAfter?: number, provider?: ChatModel["provider"]) {
  if (provider === "openai" && ["PROVIDER_UNAVAILABLE", "PROVIDER_STREAM_INTERRUPTED", "PROVIDER_EMPTY_RESPONSE",
    "PROVIDER_TRUNCATED_NO_ANSWER", "PROVIDER_INVALID_RESPONSE", "PROVIDER_GENERATION_INCOMPLETE", "PROVIDER_REQUEST_FAILED",
    "GENERATION_TIMEOUT", "NETWORK_ERROR"].includes(code)) return errorMessages.OPENAI_CALL_FAILED;
  const message = errorMessages[code];
  if (!message || !technicalLimits.has(code)) return message;
  return message + (retryAfter && retryAfter > 0 ? `请约 ${retryAfter} 秒后重试。`
    : code === "GENERATION_IN_PROGRESS" ? "可以等待回复完成或停止生成。" : "请稍后重试。");
}

export interface Attempt {
  id: string;
  model: ChatModel | null;
  role: ChatPersona | null;
  roleVersion?: number;
  roleName?: string;
  thinkingChoice: ThinkingChoice | null;
  reasoningMode?: OpenAIReasoningMode;
  thinkingVersion?: string;
  accepted?: boolean;
  retryOf?: string;
  answer: string;
  thinking: string;
  state: AttemptState;
  error?: string;
  retryAfter?: number;
  correlation?: string;
  savedErrorCode?: string;
  createdAt?: string | number;
  contextOmitted?: boolean;
  contextCompression?: ContextStatusEvent["compression"];
  privateContextLimited?: boolean;
  webContextOmitted?: boolean;
  webMode?: ChatWebMode;
  web?: ChatWebEvidence;
  searchPhase?: SearchPhase;
  liveWebCalls?: ChatWebCall[];
  files?: ChatFile[];
  historyReferences?: HistoryRetrievalReference[];
  imported?: HistoryImportedMessage;
}

type ContextStatusEvent = Extract<ChatStreamEvent, { type: "context_status" }>;

export function applyContextStatus(attempt: Attempt, status: ContextStatusEvent): Attempt {
  const compression = status.compression;
  return {
    ...attempt,
    contextOmitted: status.olderHistoryOmitted === true || attempt.contextOmitted,
    privateContextLimited: status.privateContextLimited === true || attempt.privateContextLimited,
    contextCompression: compression === "paused" || compression === "budget_insufficient" || compression === "completed"
      ? compression : attempt.contextCompression,
  };
}

export interface Turn {
  id: string;
  prompt: string;
  attempts: Attempt[];
  createdAt?: string | number;
  attemptCursor?: string | null;
  legacyAssistant?: boolean;
  imported?: HistoryImportedMessage;
}

export interface Branch {
  id: string;
  turns: Turn[];
}

export function isPromptTooLong(prompt: string) {
  if (prompt.length <= Math.floor(chatStorageTextBytes / 3)) return false;
  return prompt.length > chatStorageTextBytes || encoder.encode(prompt).length > chatStorageTextBytes;
}

export function makeContext(history: Turn[], prompt: string) {
  const turns: ChatTurn[] = [];
  for (const turn of history) {
    const attempt = turn.attempts.at(-1);
    if (turn.imported?.contextEligible === false || attempt?.imported?.contextEligible === false) continue;
    if (attempt && (attempt.state === "done" || attempt.state === "length") && attempt.answer.trim()) {
      turns.push({ role: "user", content: turn.prompt }, { role: "assistant", content: attempt.answer });
    }
  }

  turns.push({ role: "user", content: prompt });
  return { turns };
}

export function retryTarget(attempts: Attempt[]) {
  const rejected = new Set(attempts.filter((attempt) => attempt.error === "RETRY_TARGET_UNAVAILABLE").map((attempt) => attempt.retryOf));
  return [...attempts].reverse().find((attempt) => attempt.accepted && !attempt.imported && !rejected.has(attempt.id))?.id;
}
