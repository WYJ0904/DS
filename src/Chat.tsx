/* Adapted from DeepSeek Chat Demo's Welcome, SessionView, MessageList, BranchSwitcher and
 * ChatInput (MIT). Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { dsUsagePolicy } from "../server/contracts/ds-eligibility";
import { classifyMemoryIntent } from "../server/contracts/ds-memory-intent";
import { ChatMemoryPanel, useChatMemory } from "./ChatMemory";
import { ConversationMemoryDialog } from "./DsConversationMemory";
import type { ChatFile } from "../server/contracts/ds-files";
import type { LibraryFile } from "../server/contracts/ds-library";
import { videoSourceFormat } from "../server/contracts/ds-video";
import type { ChatModel } from "../server/contracts/ds-models";
import { isChatWebMode, type ChatWebMode } from "../server/contracts/ds-tools";
import { chatRequestBodyBytes, thinkingChoiceAllowed, type ChatStreamEvent, type ChatUsagePolicy, type ThinkingChoice, type OpenAIReasoningMode } from "../server/contracts/task11-chat";
import { isLocalClockQuestion } from "../server/ds-chat/current-time";
import { readSse } from "../server/ds-chat/sse";
import type { accountStatusLabel } from "./Account";
import { adminToolSelfTestHeaders, AttachmentPanel, AttachmentPicker, AttachmentPreview,
  fileAvailableForModel, fileErrors, fileStatus, fileUploadProblem, LocalAttachmentText, type FileUploadCapability } from "./ChatFiles";
import { ChatReply } from "./ChatReply";
import { VoiceInput } from "./VoiceInput";
import { readOperationQuote, quoteErrors } from "./operation-quote";
import { chatQuoteRequestHeader, saleQuoteHeader, walletChargeHeader } from "../server/contracts/ds-sale-quote";
import { useOperationConfirmation } from "./OperationQuoteDialog";
import { VoicePlaybackScope } from "./VoicePlayback";
import { VoicePrivacyNotice, type VoicePrivacyConsent } from "./VoicePrivacyNotice";
import { updateWebCalls, WebSearchToggle } from "./ChatWeb";
import { RoleScene, ReadingOutline } from "./ChatReading";
import { ChatHistorySidebar } from "./ChatHistorySidebar";
import {
  credentialHeaders, HistoryError, historyErrorMessages, historyFetch, historyPath, historyTurn, historyUrlTarget,
  type HistoryAck, type HistoryConversation, type HistoryMode, type HistoryTarget,
} from "./chat-history-api";
import { useHistoryDetail, type HistoryAvailability } from "./use-history-detail";
import { useChatFiles } from "./use-chat-files";
import { downloadLibraryFile, takeLibrarySelection } from "./library-api";
import { applyContextStatus, browserTimeZone, errorMessages, generationErrorText, isPromptTooLong, isSessionIssue, makeContext, retryTarget, type Attempt, type Branch, type FreeMonthlyUsage, type SessionIssue, type Turn } from "./chat-session";
import { ModelPicker, modelAvailabilityLabel } from "./ModelPicker";
import { IconMemoryOutline16 } from "./icons";
import { BranchSwitcher } from "./deepseek-ui/BranchSwitcher";
import { Button } from "./deepseek-ui/Button";
import { IconButton } from "./deepseek-ui/IconButton";
import { ComposerControls, ComposerSend } from "./deepseek-ui/ComposerControls";
import { personaForRole, type RoleOption } from "./role-api";

type Models = { kind: "loading" }
  | { kind: "ready"; items: ChatModel[]; usage?: ChatUsagePolicy; freeQuota?: FreeMonthlyUsage; localFiles?: FileUploadCapability;
    platformToolsSponsored?: true; temporaryChatAvailable?: true; walletCharging?: true; directCharging?: true }
  | { kind: "error"; code: string };
type AccountStatus = keyof typeof accountStatusLabel;
type DraftSnapshot = {
  text: string;
  start: number;
  end: number;
  direction: HTMLTextAreaElement["selectionDirection"];
  role: string;
  target?: HistoryTarget;
  expires: number;
};
export type DraftSession = {
  guest?: { text: string; target?: HistoryTarget };
  prepareNew?: () => boolean;
  next?: DraftSnapshot;
};
const branchLabel = (index: number) => index < 1 ? "原对话" : `分支 ${index}`;

type AdminToolSession = { context: string; optedIn: boolean };
// A conversation remount can keep the deliberate selection for the exact
// current account session. Nothing survives a page reload or account change.
let adminToolSession: AdminToolSession | undefined;

interface Selection {
  model: ChatModel;
  choice: ThinkingChoice;
  reasoningMode?: OpenAIReasoningMode;
  webMode: ChatWebMode;
  notice?: string;
}

interface ActiveRequest {
  awaitingQuote?: boolean;
  controller: AbortController;
  requestId: string;
  stopping: boolean;
  stopTimer?: number;
}

interface HistorySubmission {
  quoteId?: string;
  walletCharge?: true;
  requestId: string;
  prompt: string;
  conversationId: string;
  body: string;
  mode: HistoryMode;
  branchId: string;
  clearAttachmentsOnAccept: boolean;
  adminToolSelfTest: boolean;
  draft?: string;
}

interface RecoverableDraft {
  requestId: string;
  prompt: string;
  draft: string;
  needsSearchTopic?: true;
}

interface PendingSave {
  conversationId: string;
  requestId: string;
}

class ChatRequestError extends Error {
  constructor(code: string, readonly correlation?: string, readonly retryAfter?: number) {
    super(code);
  }
}

async function httpError(response: Response) {
  const data = await response.json().catch(() => ({})) as { error?: string; reasons?: unknown; requestId?: string };
  const code = data.error === "ELIGIBILITY_REQUIRED" && Array.isArray(data.reasons) && data.reasons.includes("CLAIM_REQUIRED")
    ? "CLAIM_REQUIRED" : data.error ?? "CHAT_UNAVAILABLE";
  const correlation = data.requestId ?? response.headers.get("X-DS-Request-Id") ?? response.headers.get("CF-Ray") ?? undefined;
  const retry = response.headers.get("Retry-After");
  const retryAfter = retry && /^\d{1,8}$/.test(retry) ? Number(retry) : undefined;
  return new ChatRequestError(code, correlation, retryAfter);
}

const webSearchPreferenceKey = (userId: string) => "ds-web-search:" + userId;

function webSearchEnabled(userId?: string) {
  try {
    return !userId || localStorage.getItem(webSearchPreferenceKey(userId)) !== "off";
  } catch {
    return true;
  }
}

function selectModel(current: Selection | null, model: ChatModel, usage?: ChatUsagePolicy, enableSearch = true, walletCharging = false): Selection {
  const webCapability = model.webCapability;
  const currentMode = current?.webMode;
  const webCanFollow = current?.model.id === model.id || Boolean(current?.model.webCapability?.platform && webCapability?.platform);
  const webMode: ChatWebMode = webCapability?.status !== "supported" ? "off"
    : webCanFollow && currentMode && (currentMode === "off" || webCapability.modes.includes(currentMode)) ? currentMode
      : enableSearch && webCapability.modes.includes("search") ? "search" : "off";
  const web = { webMode };
  if (usage?.mode === "free" && model.id === usage.freeModelId && (!walletCharging || current?.model.id !== model.id)) {
    return { model, choice: usage.thinking, ...web };
  }
  const reasoningMode = current?.model.id === model.id && current.reasoningMode
    && model.thinkingCapability?.reasoningModes?.includes(current.reasoningMode) ? current.reasoningMode : model.thinkingCapability?.defaultReasoningMode;
  if (!current || current.choice === "default") return { model, choice: "default", reasoningMode, ...web, notice: current?.notice };
  const oldCapability = current.model.thinkingCapability;
  const capability = model.thinkingCapability;
  const contractChanged = current.model.id === model.id && oldCapability?.version !== capability?.version;
  if (!contractChanged && capability && oldCapability?.protocol === capability.protocol
    && thinkingChoiceAllowed(capability, current.choice)) {
    return { model, choice: current.choice, reasoningMode, ...web };
  }
  return { model, choice: "default", reasoningMode, ...web, notice: "当前型号无法沿用之前的思考设置，下一次发送将使用供应商默认。" };
}

function initialModel(items: ChatModel[], usage?: ChatUsagePolicy) {
  const ready = items.filter((item) => item.availability === "ready");
  if (usage?.mode === "free") return ready.find((item) => item.id === usage.freeModelId);
  return ready.find((item) => item.recommended) ?? ready[0];
}

const modelErrors = new Set(["MODEL_UNAVAILABLE", "MODEL_DISABLED", "MODEL_CHAT_UNSUPPORTED",
  "PROVIDER_MODEL_UNAVAILABLE", "THINKING_CAPABILITY_CHANGED", "THINKING_UNSUPPORTED",
  "WEB_TOOLS_NOT_ALLOWED", "WEB_TOOLS_UNAVAILABLE", "WEB_TOOLS_UNSUPPORTED"]);
const knownAdmissionErrors = new Set(["FREE_CHAT_UNAVAILABLE", "PAID_CHAT_UNAVAILABLE"]);

function releaseTemporaryFiles(account: string, scope: string) {
  void fetch("/api/chat/files/temporary/" + encodeURIComponent(scope), {
    method: "DELETE", headers: credentialHeaders(account), cache: "no-store", redirect: "error", keepalive: true,
  }).catch(() => undefined);
}

function changeAttempt(branches: Branch[], branchId: string, index: number, requestId: string, apply: (entry: Attempt) => Attempt) {
  return branches.map((branch) => {
    if (branch.id !== branchId) return branch;
    const turn = branch.turns[index];
    const attempt = turn?.attempts.at(-1);
    if (!attempt || attempt.id !== requestId) return branch;
    const attempts = turn.attempts.slice(0, -1);
    attempts.push(apply(attempt));
    const turns = branch.turns.slice();
    turns[index] = { ...turn, attempts };
    return { ...branch, turns };
  });
}

function batchAttemptDeltas(isActive: () => boolean, isStopping: () => boolean, update: (apply: (entry: Attempt) => Attempt) => void) {
  let answer = "";
  let thinking = "";
  let latestChannel: "answer" | "thinking" | undefined;
  let frame: number | undefined;
  function cancel() {
    if (frame === undefined) return;
    window.cancelAnimationFrame(frame);
    frame = undefined;
  }
  function flush() {
    cancel();
    if (!latestChannel || !isActive()) return;
    const delta = { answer, thinking, channel: latestChannel };
    answer = "";
    thinking = "";
    latestChannel = undefined;
    const stopping = isStopping();
    update(entry => ({
      ...entry,
      answer: entry.answer + delta.answer,
      thinking: entry.thinking + delta.thinking,
      state: stopping ? "stopping" : delta.channel === "answer" || delta.answer || entry.answer ? "writing" : "thinking",
    }));
  }
  return {
    append(channel: "answer" | "thinking", text: string) {
      if (channel === "answer") answer += text;
      else thinking += text;
      latestChannel = channel;
      frame ??= window.requestAnimationFrame(flush);
    },
    flush,
    cancel,
  };
}

export function Chat({
  drafts, onUndoRole,
  accountStatus, accountContext, accountUserId, onSessionIssue, draftRoleRef, roleOptions, defaultRoleLoading, roleRevision, renderHeaderActions,
  onActivity, siderCollapsed, historySidebar, onHistoryOpen, voiceConsent, temporary, onToggleTemporary, onOpenSavedChat,
}: {
  drafts: DraftSession;
  onUndoRole: (id: string) => void;
  accountStatus: AccountStatus;
  accountContext?: string;
  accountUserId?: string;
  temporary: boolean;
  onToggleTemporary: () => void;
  onOpenSavedChat: (target: HistoryTarget) => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
  draftRoleRef: string;
  roleOptions: readonly RoleOption[];
  defaultRoleLoading: boolean;
  roleRevision: number;
  renderHeaderActions: (role: { id: string; name?: string; disabled: boolean }, memoryButton: ReactNode, temporaryButton: ReactNode) => ReactNode;
  onActivity: (busy: boolean, started: boolean) => void;
  siderCollapsed: boolean;
  historySidebar: HTMLElement | null;
  onHistoryOpen: () => void;
  voiceConsent: VoicePrivacyConsent;
}) {
  const guest = !temporary && accountStatus === "signed_out";
  const [guestTarget] = useState(() =>
    !temporary && (accountStatus === "loading" || accountStatus === "signed_out") ? historyUrlTarget() : undefined);
  const [draft, setDraft] = useState(() => {
    const saved = drafts.guest;
    return guest && saved && saved.target?.id === guestTarget?.id && saved.target?.branchId === guestTarget?.branchId
      ? saved.text : "";
  });
  const [undo, setUndo] = useState(() => drafts.next);
  const undoSelection = useRef<DraftSnapshot>();
  const [temporaryScopeId, setTemporaryScopeId] = useState<string>();
  const temporaryScope = useRef<string>();
  const [voiceBusy, setVoiceBusy] = useState(false);
  const voiceMode = voiceConsent.mode;
  const [voiceNoticeOpen, setVoiceNoticeOpen] = useState(false);
  const { invalidate: invalidateVoiceConsent } = voiceConsent;
  const requestVoiceConsent = useCallback(() => {
    invalidateVoiceConsent();
    setVoiceNoticeOpen(true);
  }, [invalidateVoiceConsent]);
  const [stagedFile, setStagedFile] = useState<{ file: File; modelId?: string }>();
  const [readingFile, setReadingFile] = useState<{ id: string; context: string; conversationId: string }>();
  const videoPreparation = useRef<AbortController>();
  const libraryDownload = useRef<AbortController>();
  const [preparingVideo, setPreparingVideo] = useState(false);
  const [draggingFile, setDraggingFile] = useState(false);
  const dragDepth = useRef(0);
  const [models, setModels] = useState<Models>({ kind: "loading" });
  const [adminTools, setAdminTools] = useState(() => adminToolSession?.context === accountContext ? adminToolSession : undefined);
  const platformToolsSponsored = models.kind === "ready" && models.platformToolsSponsored === true;
  const adminToolAvailable = Boolean(!platformToolsSponsored && accountContext && adminTools?.context === accountContext);
  const adminToolSelfTest = adminToolAvailable && adminTools?.optedIn === true;
  const [selection, setSelection] = useState<Selection | null>(null);
  const [listVersion, setListVersion] = useState(0);
  const [branches, setBranches] = useState<Branch[]>([{ id: "original", turns: [] }]);
  const [branchId, setBranchId] = useState("original");
  const [edit, setEdit] = useState<{ turnId: string; text: string }>();
  const [busy, setBusy] = useState(false);
  const [quoteContext, setQuoteContext] = useState<string>();
  const previewPrice = Boolean(accountContext && quoteContext === accountContext);
  const directCharging = models.kind === "ready" && models.directCharging === true;
  const { confirm, dialog: operationDialog } = useOperationConfirmation();
  const quoteReview = useMemo(() => ({ preview: previewPrice, directCharging, confirm }), [previewPrice, directCharging, confirm]);
  const [stopping, setStopping] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const inflight = useRef<ActiveRequest>();
  const pane = useRef<HTMLDivElement>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [resumeHost, setResumeHost] = useState<HTMLDivElement | null>(null);
  const transcript = useRef<HTMLElement>(null);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const composerForm = useRef<HTMLFormElement>(null);
  const stick = useRef(true);
  const automaticScrollTop = useRef<number>();
  const composing = useRef(false);
  const [historyAvailability, setHistoryAvailability] = useState<HistoryAvailability>("checking");
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [historyNotice, setHistoryNotice] = useState<string>();
  const [historyAction, setHistoryAction] = useState(false);
  const [memoryManager, setMemoryManager] = useState<string>();
  const [retrySubmission, setRetrySubmission] = useState<HistorySubmission>();
  const [recoveries, setRecoveries] = useState<RecoverableDraft[]>([]);
  const [replayingSubmission, setReplayingSubmission] = useState(false);
  const [pendingSave, setPendingSave] = useState<PendingSave>();
  const [remoteStopping, setRemoteStopping] = useState<string>();
  const creation = useRef<{ id: string; roleRef: string }>();
  const [startedRoleRef, setStartedRoleRef] = useState<string>();
  const located = useRef<string>();
  const checkedRoleRevision = useRef(roleRevision);
  const prependAnchor = useRef<{ height: number; top: number }>();
  const history = useHistoryDetail(temporary ? undefined : accountContext, historyAvailability, busy || historyAction, onSessionIssue);
  const { open: openHistoryDetail, refresh: refreshHistoryDetail } = history;
  const persistent = !temporary && historyAvailability === "active";
  const conversation = history.detail?.conversation;
  const memoryDetail = history.detail?.conversationMemoryAvailable && conversation?.id === history.target?.id
    && (!history.target?.branchId || history.target.branchId === history.detail.branchId)
    ? history.detail : undefined;
  const memoryKey = accountContext && memoryDetail ? [accountContext, memoryDetail.conversation.id, memoryDetail.branchId].join(":") : undefined;
  const memorySourceMessage = memoryDetail?.messages.find(message => message.id === history.target?.messageId);
  const memorySourceAttempt = history.target?.attemptId;
  const newestSourceAttempt = memorySourceMessage?.attempts.at(-1);
  const memorySourceAnchor = memorySourceMessage && (!memorySourceAttempt || (newestSourceAttempt?.id === memorySourceAttempt
    && (newestSourceAttempt.state === "done" || newestSourceAttempt.state === "length")))
    ? { messageId: memorySourceMessage.id, attemptId: memorySourceAttempt ?? null } : undefined;
  useEffect(() => {
    setMemoryManager(current => current === memoryKey ? current : undefined);
  }, [memoryKey]);
  const activeRoleRef = (conversation?.role ? conversation.roleRef : conversation?.roleKey) ?? startedRoleRef ?? draftRoleRef;
  const activeRole = roleOptions.find(({ id }) => id === activeRoleRef);
  const persona = personaForRole(activeRoleRef);
  const isCustom = activeRoleRef !== persona;
  const readOnlyRole = Boolean(conversation?.role && conversation.role.status !== "active");
  const draftRoleBlocked = !conversation && ((!startedRoleRef && defaultRoleLoading) || !activeRole || (isCustom && !persistent));
  const fileTools = useChatFiles(accountContext, temporary ? temporaryScopeId : conversation?.id, onSessionIssue, quoteReview, adminToolSelfTest,
    models.kind === "ready" && models.walletCharging === true);
  const historyTurns = useMemo(() => history.detail?.messages.map(historyTurn) ?? [], [history.detail?.messages]);
  const localSave = pendingSave?.conversationId === history.target?.id ? pendingSave : undefined;
  const saveConfirmed = Boolean(localSave && historyTurns.some((turn) => turn.attempts.some((attempt) =>
    attempt.id === localSave.requestId && attempt.state !== "waiting" && attempt.state !== "writing")));
  const awaitingSave = localSave && !saveConfirmed ? localSave : undefined;
  const inProgress = useMemo(() => historyTurns.find((turn) => {
    const attempt = turn.attempts.at(-1);
    return attempt?.id !== awaitingSave?.requestId && (attempt?.state === "waiting" || attempt?.state === "writing");
  })?.attempts.at(-1), [historyTurns, awaitingSave?.requestId]);
  const reportHistoryAvailability = useCallback((value: HistoryAvailability) => {
    setHistoryAvailability((current) => current === "active" && value === "unavailable" ? current : value);
  }, []);
  const historyBlocked = Boolean(readOnlyRole || conversation?.archivedAt || history.loading || historyAction || (history.target && !history.detail));

  const items = models.kind === "ready" ? models.items : [];
  const usage = models.kind === "ready" ? models.usage : undefined;
  const walletCharging = models.kind === "ready" && models.walletCharging === true;
  const temporaryAvailable = models.kind === "ready" && models.temporaryChatAvailable === true;
  const free = usage?.mode === "free";
  const freeQuota = free && models.kind === "ready" ? models.freeQuota : undefined;
  const quotaTimeZone = freeQuota?.timeZone;
  const monthFormat = useMemo(() => quotaTimeZone
    ? new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", timeZone: quotaTimeZone }) : undefined, [quotaTimeZone]);
  const currentQuota = freeQuota && freeQuota.month === monthFormat?.format(new Date()) ? freeQuota : undefined;
  const quotaExhausted = Boolean(currentQuota && (currentQuota.questions >= currentQuota.questionLimit || currentQuota.tokens >= currentQuota.tokenLimit));
  const model = items.find((item) => item.id === selection?.model.id);
  const toolsAvailable = persistent || (temporary && temporaryAvailable);
  const webCapability = toolsAvailable && model?.webCapability?.status === "supported" ? model.webCapability : undefined;
  const webMode = webCapability ? selection?.webMode ?? "off" : "off";
  const automaticWebMode = Boolean(webCapability && (webCapability.platform || model?.provider === "deepseek"));
  const fileCapability = toolsAvailable && model?.fileCapability?.status === "supported" ? model.fileCapability : undefined;
  const uploadCapability: FileUploadCapability | undefined =
    fileCapability ?? (persistent && models.kind === "ready" ? models.localFiles : undefined);
  const uploadModelId = uploadCapability?.localReadOnly ? undefined : model?.id;
  useEffect(() => () => {
    videoPreparation.current?.abort();
    libraryDownload.current?.abort();
  }, [accountContext, model?.id]);
  useEffect(() => () => {
    if (temporary && accountContext && temporaryScope.current) releaseTemporaryFiles(accountContext, temporaryScope.current);
  }, [temporary, accountContext]);
  const availableForModel = (file: ChatFile) => fileAvailableForModel(file, model?.id, fileCapability);
  const selectedFiles = fileTools.selected;
  const incompatibleFiles = selectedFiles.some(file => !availableForModel(file));
  const pendingFile = fileTools.retry;
  const retrySupportsModel = pendingFile && Boolean(uploadCapability) && pendingFile.modelId === uploadModelId
    && pendingFile.chunked === Boolean(uploadCapability?.chunkBytes) && pendingFile.adminToolSelfTest === adminToolSelfTest;
  const historyReady = temporary ? temporaryAvailable
    : historyAvailability === "disabled" || (persistent && !historyBlocked && !inProgress && !retrySubmission && !awaitingSave);
  const ready = accountStatus === "authenticated" && model?.availability === "ready" && historyReady && !draftRoleBlocked;
  const freeModel = usage?.mode === "free" ? items.find((item) => item.id === usage.freeModelId && item.availability === "ready") : undefined;
  const freeThinking = usage?.mode === "free" && freeModel?.thinkingCapability
    ? thinkingChoiceAllowed(freeModel.thinkingCapability, usage.thinking) : false;
  const walletCharge = walletCharging && usage?.mode === "free"
    && (quotaExhausted || model?.id !== freeModel?.id || selection?.choice !== usage.thinking);
  const usageError = usage?.mode === "unavailable" || (usage?.mode === "free" && !freeThinking)
    ? "FREE_CHAT_UNAVAILABLE"
    : walletCharge ? undefined
      : usage?.mode === "free" && (model?.id !== freeModel?.id || selection?.choice !== usage.thinking)
        ? "PAID_CHAT_UNAVAILABLE" : quotaExhausted ? "FREE_MONTHLY_LIMIT" : undefined;
  const canGenerate = ready && !usageError;
  const canAttach = Boolean(uploadCapability && (uploadCapability.localReadOnly
    ? accountStatus === "authenticated" && historyReady && !draftRoleBlocked : canGenerate)
    && !busy && !fileTools.mutating);
  const canAddFile = canAttach && !historyAction && !pendingFile?.chunked;
  const confirmAttachments = Boolean(uploadCapability && (uploadCapability.localReadOnly || fileCapability?.platform || model?.provider === "deepseek"));
  const localTextFile = readingFile && readingFile.context === accountContext && readingFile.conversationId === conversation?.id
    ? fileTools.files.find(file => file.id === readingFile.id && file.localTextAvailable && file.status === "ready") : undefined;
  const branch = branches.find((item) => item.id === branchId) ?? branches[0];
  const showSavedTurns = persistent && !busy && !replayingSubmission && !awaitingSave && !retrySubmission;
  const turns = showSavedTurns ? historyTurns : branch.turns;
  const unsavedTurns = showSavedTurns ? recoveries.filter(recovery => !turns.some(turn => turn.id === recovery.requestId)) : [];
  const hasTranscript = Boolean(turns.length || unsavedTurns.length);
  const displayBranches = showSavedTurns ? history.detail?.branches ?? [] : branches;
  const displayBranchId = showSavedTurns ? history.detail?.branchId : branchId;
  const displayBranchIndex = displayBranches.findIndex(candidate => candidate.id === displayBranchId);
  const branchNavigationDisabled = busy || history.loading || historyAction || Boolean(awaitingSave);
  const playbackScope = voiceMode ? JSON.stringify([history.target?.id, history.target?.messageId, displayBranchId]) : "";
  const tooLong = isPromptTooLong(draft.trim());
  const openMemoryManager = memoryKey && showSavedTurns && !history.loading && !historyAction ? () => setMemoryManager(memoryKey) : undefined;
  const memory = useChatMemory({account:accountContext, roleRef:activeRoleRef ?? "general",
    conversationId:history.target?.id ?? null, branchId:history.detail?.branchId,
    historyRevision:memoryDetail?.conversation.revision, onSessionIssue});
  const memoryIntent = temporary ? undefined : classifyMemoryIntent(draft);
  const billing = canGenerate && usage?.mode === "free" && !memoryIntent
    ? walletCharge ? "本次按用量付费（钱包结算）"
      : currentQuota ? "本次使用免费额度" : "本档可用免费额度，以发送时余量为准"
    : undefined;
  const canSendMemory = Boolean(accountContext && activeRoleRef && !readOnlyRole && !conversation?.archivedAt
    && !history.loading && !historyAction && !fileTools.selected.length && !fileTools.mutating);
  const canSend = (memoryIntent ? canSendMemory : canGenerate) && Boolean(draft.trim()) && !tooLong && !busy && !voiceBusy
    && !memory.pending && !incompatibleFiles && !pendingFile?.chunked;

  useLayoutEffect(() => {
    if (guest) drafts.guest = draft ? { text: draft, target: guestTarget } : undefined;
    drafts.next = undefined;
    const selection = undoSelection.current;
    undoSelection.current = undefined;
    if (selection && draft === selection.text) {
      draftField.current?.focus({ preventScroll: true });
      draftField.current?.setSelectionRange(selection.start, selection.end, selection.direction);
    }
  }, [drafts, guest, guestTarget, draft]);

  const guardUnload = (guest || temporary) && Boolean(draft);
  useEffect(() => {
    if (!guardUnload) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [guardUnload]);

  useLayoutEffect(() => {
    drafts.prepareNew = () => {
      const field = draftField.current;
      if (!field?.value) return true;
      // A local-only transcript cannot be reopened by ID. Allow canceling its loss.
      if (temporary || guestTarget || (!guest && !accountContext) || historyBlocked || (startedRoleRef && !history.detail)) {
        return window.confirm("此对话的草稿无法恢复。仍要开启新对话吗？");
      }
      drafts.next = {
        text: field.value, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection,
        role: activeRoleRef, expires: Date.now() + 12_000,
        target: history.detail ? { id: history.detail.conversation.id, branchId: history.detail.branchId } : undefined,
      };
      drafts.guest = undefined;
      return true;
    };
    return () => { drafts.prepareNew = undefined; };
  }, [drafts, guest, guestTarget, temporary, accountContext, historyBlocked, startedRoleRef, history.detail, activeRoleRef]);

  useLayoutEffect(() => {
    if (!undo) return;
    if (draft || history.target || startedRoleRef || busy || voiceBusy || fileTools.mutating || selectedFiles.length) {
      setUndo(undefined);
      return;
    }
    const timer = window.setTimeout(() => setUndo(undefined), undo.expires - Date.now());
    return () => window.clearTimeout(timer);
  }, [undo, draft, history.target, startedRoleRef, busy, voiceBusy, fileTools.mutating, selectedFiles.length]);

  async function undoNewChat() {
    setUndo(undefined);
    if (!undo || draft || draftField.current?.value || history.target || Date.now() >= undo.expires) return;
    if (undo.target) {
      const original = await openHistoryDetail(undo.target);
      if (!original) return;
      const previous = original.conversation;
      if (previous.id !== undo.target.id || original.branchId !== undo.target.branchId
        || previous.archivedAt || previous.deletedAt || (previous.role && previous.role.status !== "active")
        || (previous.role ? previous.roleRef : previous.roleKey) !== undo.role) {
        setHistoryNotice("原对话或分支已变更，无法恢复草稿。");
        return;
      }
    } else {
      onUndoRole(undo.role);
    }
    const field = draftField.current;
    if (!field || field.value) return;
    undoSelection.current = undo;
    setDraft(undo.text);
  }

  useLayoutEffect(() => {
    onActivity(busy || historyAction || memory.pending, Boolean(history.target || startedRoleRef));
  }, [onActivity, busy, historyAction, memory.pending, history.target, startedRoleRef]);

  useEffect(() => {
    if (!accountUserId) return;
    const preferenceKey = webSearchPreferenceKey(accountUserId);
    function syncSearchPreference(event: StorageEvent) {
      if (event.storageArea !== window.localStorage || event.key !== preferenceKey && event.key !== null) return;
      const webMode = webSearchEnabled(accountUserId) ? "search" : "off";
      setSelection(current => current?.model.webCapability?.modes.includes("search") && current.webMode !== webMode
        ? { ...current, webMode } : current);
    }
    window.addEventListener("storage", syncSearchPreference);
    return () => window.removeEventListener("storage", syncSearchPreference);
  }, [accountUserId]);

  function refreshModels() {
    setListVersion((version) => version + 1);
  }

  const quotaRefresh = useRef<AbortController>();
  const refreshFreeQuota = useCallback(() => {
    if (!accountContext || !quotaTimeZone) return;
    quotaRefresh.current?.abort();
    const controller = new AbortController();
    quotaRefresh.current = controller;
    void fetch("/api/chat/models", {
      headers: credentialHeaders(accountContext), cache: "no-store", redirect: "error", signal: controller.signal,
    }).then(async response => {
      if (!response.ok) return;
      const { freeQuota: next } = await response.json() as { freeQuota?: FreeMonthlyUsage };
      if (next && !controller.signal.aborted) setModels(current => current.kind === "ready" ? { ...current, freeQuota: next } : current);
    }).catch(() => {
      // Actions still rely on server-side quota admission when the display cannot refresh.
    });
  }, [accountContext, quotaTimeZone]);

  useEffect(() => {
    window.addEventListener("focus", refreshFreeQuota);
    return () => {
      window.removeEventListener("focus", refreshFreeQuota);
      quotaRefresh.current?.abort();
    };
  }, [refreshFreeQuota]);

  function toggleAdminTools() {
    if (!accountContext || !adminToolAvailable || models.kind === "loading" || busy || historyAction
      || fileTools.mutating || inProgress || replayingSubmission) return;
    adminToolSession = { context: accountContext, optedIn: !adminToolSelfTest };
    setAdminTools(adminToolSession);
    setModels({ kind: "loading" });
    setStagedFile(undefined);
  }

  useEffect(() => {
    if (adminToolSession?.context !== accountContext) adminToolSession = undefined;
    if (accountStatus !== "authenticated" || !accountContext) return;
    const controller = new AbortController();
    setModels({ kind: "loading" });

    async function refresh(context: string) {
      try {
        const response = await fetch("/api/chat/models", {
          headers: { ...credentialHeaders(context), ...adminToolSelfTestHeaders(adminToolSelfTest) }, cache: "no-store", redirect: "error",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
        });
        if (!response.ok) throw await httpError(response);
        const { models: available, usage, freeQuota, adminLiveToolsAvailable, localFiles, platformToolsSponsored: sponsored,
          temporaryChatAvailable, walletCharging: paid, directCharging: direct } = await response.json() as {
          models: ChatModel[]; usage?: ChatUsagePolicy; adminLiveToolsAvailable?: true; localFiles?: FileUploadCapability;
          freeQuota?: FreeMonthlyUsage; platformToolsSponsored?: true; temporaryChatAvailable?: true; walletCharging?: true; directCharging?: true;
        };
        if (controller.signal.aborted) return;
        if (Boolean(adminToolSession?.context === context && adminToolSession.optedIn) !== adminToolSelfTest) return;
        adminToolSession = sponsored !== true && adminLiveToolsAvailable === true ? { context, optedIn: adminToolSelfTest } : undefined;
        setAdminTools(adminToolSession);
        setModels({ kind: "ready", items: available, usage, freeQuota, localFiles: localFiles ? { ...localFiles, localReadOnly: true } : undefined,
          platformToolsSponsored: sponsored === true ? true : undefined, temporaryChatAvailable: temporaryChatAvailable === true ? true : undefined,
          walletCharging: paid === true ? true : undefined, directCharging: direct === true ? true : undefined });
        setSelection((previous) => {
          const selected = previous && (usage?.mode !== "free" || paid === true)
            ? available.find((item) => item.id === previous.model.id)
            : initialModel(available, usage);
          return selected ? selectModel(previous, selected, usage, webSearchEnabled(accountUserId), paid === true)
            : usage?.mode === "free" ? null : previous;
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        const code = error instanceof ChatRequestError ? error.message : "NETWORK_ERROR";
        if (isSessionIssue(code)) {
          onSessionIssue(context, code);
          return;
        }
        setModels({ kind: "error", code });
      }
    }
    void refresh(accountContext);
    return () => controller.abort();
  }, [accountStatus, accountContext, accountUserId, listVersion, onSessionIssue, adminToolSelfTest]);

  useEffect(() => {
    function disconnect() {
      const active = inflight.current;
      inflight.current = undefined;
      if (!active) return;
      window.clearTimeout(active.stopTimer);
      active.controller.abort();
    }

    window.addEventListener("pagehide", disconnect);
    return () => {
      window.removeEventListener("pagehide", disconnect);
      disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const current = pane.current;
    const anchor = prependAnchor.current;
    if (!current || !anchor) return;
    prependAnchor.current = undefined;
    current.scrollTop = anchor.top + current.scrollHeight - anchor.height;
  }, [turns]);

  const scrollToBottom = useCallback((current: HTMLDivElement) => {
    current.scrollTop = current.scrollHeight;
    automaticScrollTop.current = current.scrollTop;
  }, []);

  useEffect(() => {
    const current = pane.current;
    if (!current) return;
    const field = draftField.current;
    const observer = new ResizeObserver(entries => {
      if (stick.current) scrollToBottom(current);
      if (field && document.activeElement === field && field.selectionStart === field.value.length
        && entries.some(entry => entry.target === field)) {
        field.scrollTop = field.scrollHeight;
      }
    });
    observer.observe(current);
    if (field) observer.observe(field);
    if (transcript.current) observer.observe(transcript.current);
    return () => observer.disconnect();
  }, [hasTranscript, scrollToBottom]);

  useEffect(() => {
    const current = history.target?.messageId;
    if (!current || !history.detail) return;
    const row = pane.current?.querySelector<HTMLElement>("[data-chat-message=" + CSS.escape(current) + "]");
    if (!row) return;
    const attempt = history.target?.attemptId;
    const reply = attempt ? row.querySelector<HTMLElement>("[data-chat-attempt=" + CSS.escape(attempt) + "]") : undefined;
    if (attempt && !reply) return;
    const location = reply ? current + ":" + attempt : current;
    if (located.current === location) return;
    located.current = location;
    stick.current = false;
    (reply ?? row).scrollIntoView({ block: "center" });
    (reply ?? row).focus({ preventScroll: true });
  }, [history.target, history.detail]);

  useEffect(() => {
    if (busy || checkedRoleRevision.current === roleRevision) return;
    checkedRoleRevision.current = roleRevision;
    if (history.target) void history.refresh();
  }, [busy, history, roleRevision]);

  useEffect(() => {
    if (retrySubmission && history.detail?.messages.some((message) =>
      message.attempts.some((attempt) => attempt.id === retrySubmission.requestId))) {
      setRetrySubmission(undefined);
      setHistoryNotice(undefined);
    }
  }, [retrySubmission, history.detail]);

  useEffect(() => {
    setRemoteStopping((current) => current === inProgress?.id ? current : undefined);
  }, [inProgress?.id]);

  useEffect(() => { if (saveConfirmed) setPendingSave(undefined); }, [saveConfirmed]);

  const followLatest = useCallback(() => {
    stick.current = true;
    setScrolledUp(false);
  }, []);

  async function jumpToLatest() {
    if (history.target?.messageId) {
      await history.open({ id: history.target.id, branchId: history.detail?.branchId });
    }
    followLatest();
    if (pane.current) scrollToBottom(pane.current);
    pane.current?.focus({ preventScroll: true });
  }

  function trackScroll() {
    const current = pane.current;
    if (!current) return;
    const top = current.scrollTop;
    // An earlier automatic scroll can dispatch its event after Markdown has
    // grown. The resize callback will follow that growth in the same frame.
    if (stick.current && top === automaticScrollTop.current) return;
    stick.current = current.scrollHeight - top - current.clientHeight < 72;
    setScrolledUp(!stick.current);
  }

  const openHistory = useCallback((target: HistoryTarget) => {
    if (busy || historyAction) return;
    if (target.id !== history.target?.id) fileTools.clearSelection();
    located.current = undefined;
    setDraft("");
    setStagedFile(undefined);
    setReadingFile(undefined);
    setEdit(undefined);
    setRetrySubmission(undefined);
    setRecoveries([]);
    setPendingSave(undefined);
    setHistoryNotice(undefined);
    if (target.messageId) stick.current = false;
    else followLatest();
    void openHistoryDetail(target);
    onHistoryOpen();
  }, [busy, historyAction, history.target?.id, fileTools.clearSelection, followLatest, openHistoryDetail, onHistoryOpen]);

  const openMemorySource = useCallback((target: HistoryTarget) => {
    if (busy || historyAction) return;
    if (target.id !== history.target?.id || target.branchId !== history.detail?.branchId) {
      openHistory(target);
      return;
    }
    located.current = undefined;
    stick.current = false;
    void openHistoryDetail(target, { keepDetail: true });
  }, [busy, historyAction, history.target?.id, history.detail?.branchId, openHistory, openHistoryDetail]);

  const updateHistory = useCallback((id: string, action: string, changed?: HistoryConversation) => {
    if (id !== history.target?.id) return;
    if (changed?.deletedAt || action === "purge") {
      void openHistoryDetail(undefined);
      creation.current = undefined;
      setStartedRoleRef(undefined);
      setDraft("");
      setEdit(undefined);
      setRetrySubmission(undefined);
      setRecoveries([]);
      setPendingSave(undefined);
    } else {
      void refreshHistoryDetail();
    }
  }, [history.target?.id, openHistoryDetail, refreshHistoryDetail]);

  async function switchBranch(id: string) {
    setEdit(undefined);
    setHistoryNotice(undefined);
    followLatest();
    if (!persistent) {
      setBranchId(id);
      return;
    }
    if (!conversation || !accountContext || historyAction) return;
    if (conversation.archivedAt) {
      await history.open({ id: conversation.id, branchId: id });
      return;
    }
    setHistoryAction(true);
    try {
      await historyFetch(accountContext, historyPath(conversation.id), {
        method: "PATCH",
        body: JSON.stringify({ action: "selectBranch", revision: conversation.revision, branchId: id }),
      });
      await history.open({ id: conversation.id });
    } catch (error) {
      const code = error instanceof HistoryError ? error.message : "NETWORK_ERROR";
      if (isSessionIssue(code)) onSessionIssue(accountContext, code);
      else {
        setHistoryNotice(historyErrorMessages[code] ?? historyErrorMessages.HISTORY_UNAVAILABLE);
        await history.refresh();
      }
    } finally {
      setHistoryAction(false);
    }
  }

  async function pageHistory(direction: "older" | "newer") {
    const current = pane.current;
    if (direction === "older" && current) {
      stick.current = false;
      prependAnchor.current = { height: current.scrollHeight, top: current.scrollTop };
    }
    await history.page(direction);
    // A failed page has no list change to trigger the layout effect.
    window.requestAnimationFrame(() => { prependAnchor.current = undefined; });
  }

  async function createConversation(account: string, signal: AbortSignal) {
    creation.current ??= { id: crypto.randomUUID(), roleRef: activeRoleRef };
    setStartedRoleRef(creation.current.roleRef);
    const response = await historyFetch(account, "/api/history", {
      method: "POST", body: JSON.stringify(creation.current), signal,
    });
    const { conversation } = await response.json() as { conversation: HistoryConversation };
    return conversation;
  }

  async function ensureAttachmentConversation(account: string, signal: AbortSignal) {
    if (temporary) {
      if (temporaryScope.current) return temporaryScope.current;
      const response = await historyFetch(account, "/api/chat/files/temporary", { method: "POST", signal });
      const { scopeId } = await response.json() as { scopeId?: string };
      if (!scopeId) throw new HistoryError("FILE_UPLOAD_UNKNOWN", 503);
      if (signal.aborted) releaseTemporaryFiles(account, scopeId);
      signal.throwIfAborted();
      temporaryScope.current = scopeId;
      setTemporaryScopeId(scopeId);
      return scopeId;
    }
    if (conversation) return conversation.id;
    const created = await createConversation(account, signal);
    signal.throwIfAborted();
    await history.open({ id: created.id });
    setHistoryRefresh((value) => value + 1);
    return created.id;
  }

  function selectFile(file: File) {
    if (!uploadCapability || !canAddFile) return;
    if (!confirmAttachments) {
      void uploadFile(file);
      return;
    }
    const problem = fileUploadProblem(file, uploadCapability);
    fileTools.setNotice(problem);
    if (!problem) setStagedFile({ file, modelId: uploadModelId });
  }

  function fileDrag(event: DragEvent<HTMLDivElement>, phase: "enter" | "over" | "leave" | "drop") {
    if (!event.dataTransfer.types.includes("Files") && !(phase === "leave" && dragDepth.current)) return;
    event.preventDefault();
    const allowed = confirmAttachments && canAddFile;
    if (phase === "enter" && allowed) {
      dragDepth.current++;
      setDraggingFile(true);
    } else if (phase === "over") {
      event.dataTransfer.dropEffect = allowed ? "copy" : "none";
    } else if (phase === "leave") {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDraggingFile(false);
    } else if (phase === "drop") {
      dragDepth.current = 0;
      setDraggingFile(false);
      if (!allowed) return;
      if (event.dataTransfer.files.length !== 1) {
        fileTools.setNotice("请每次拖入一个文件。");
        return;
      }
      selectFile(event.dataTransfer.files[0]);
    }
  }

  async function uploadFile(file: File, requestId?: string, libraryId?: string, ensureTarget?: (signal: AbortSignal) => Promise<string>) {
    if (!uploadCapability || !accountContext || !canAttach || inflight.current || videoPreparation.current) return;
    if (!ensureTarget) setHistoryAction(true);
    try {
      let videoParts: import("./video-evidence").VideoUploadParts | undefined;
      const video = videoSourceFormat(file.name.trim());
      if (video && uploadCapability.videoFormats?.includes(video) && !(requestId && fileTools.retry?.requestId === requestId)) {
        const controller = new AbortController();
        videoPreparation.current = controller;
        setPreparingVideo(true);
        fileTools.setNotice("正在本地提取视频画面和分段音轨…");
        try {
          const { prepareVideoUploadPlan } = await import("./video-evidence");
          requestId ??= crypto.randomUUID();
          videoParts = await prepareVideoUploadPlan(file, requestId, controller.signal);
          controller.signal.throwIfAborted();
        } catch (error) {
          if (!controller.signal.aborted) {
            const code = error instanceof Error && "code" in error ? String(error.code) : "VIDEO_DECODE_UNAVAILABLE";
            fileTools.setNotice(fileErrors[code] ?? fileErrors.VIDEO_DECODE_UNAVAILABLE);
          }
          return;
        } finally {
          videoPreparation.current = undefined;
          setPreparingVideo(false);
        }
      }
      await fileTools.upload(file, uploadModelId, uploadCapability,
        ensureTarget ?? (signal => ensureAttachmentConversation(accountContext, signal)), requestId,
        { original: file, libraryId, temporary, videoParts, videoQuestion: draft });
    } finally {
      if (!ensureTarget) {
        setHistoryAction(false);
        refreshFreeQuota();
      }
    }
  }

  async function attachFromLibrary(files: LibraryFile[]) {
    if (temporary || !accountContext || !model || !uploadCapability?.platform || !canAddFile || inflight.current || libraryDownload.current) return;
    const controller = new AbortController();
    libraryDownload.current = controller;
    const account = accountContext;
    let targetId = conversation?.id;
    async function ensureTarget(signal: AbortSignal) {
      controller.signal.throwIfAborted();
      if (!targetId) targetId = await ensureAttachmentConversation(account, signal);
      return targetId;
    }
    setHistoryAction(true);
    try {
      for (const file of files) {
        controller.signal.throwIfAborted();
        const video = videoSourceFormat(file.name);
        if (video && uploadCapability.videoFormats?.includes(video)) {
          fileTools.setNotice("正在读取视频…");
          const blob = await downloadLibraryFile(account, file.id, controller.signal);
          controller.signal.throwIfAborted();
          await uploadFile(new File([blob], file.name, { type: blob.type }), undefined, file.id, ensureTarget);
        } else {
          await fileTools.attach(file, model.id, ensureTarget);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(account, error.message);
      else fileTools.setNotice("暂时无法引用文件，请重试。");
    } finally {
      libraryDownload.current = undefined;
      setHistoryAction(false);
      if (!controller.signal.aborted) refreshFreeQuota();
    }
  }

  useEffect(() => {
    if (temporary || !accountContext || !model || !uploadCapability?.platform || !canAddFile || inflight.current || libraryDownload.current) return;
    const files = takeLibrarySelection(accountContext);
    if (files.length) void attachFromLibrary(files);
  });

  async function removeFile(id: string) {
    if (busy || historyAction || fileTools.mutating) return;
    setHistoryAction(true);
    try {
      await fileTools.remove(id);
    } finally {
      setHistoryAction(false);
    }
  }

  async function cancelPendingFile() {
    if (busy || historyAction || fileTools.mutating) return;
    setHistoryAction(true);
    try {
      await fileTools.cancelRetry();
    } finally {
      setHistoryAction(false);
    }
  }

  async function generate(prompt: string, index: number, mode: HistoryMode) {
    if (!canGenerate || !model || !selection || !accountContext || !prompt || isPromptTooLong(prompt) || inflight.current) return;
    if (incompatibleFiles || pendingFile?.chunked) return;
    const account = accountContext;
    const submittedDraft = mode === "send" ? draft : undefined;
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    const active: ActiveRequest = { controller, requestId, stopping: false };
    const { signal } = controller;
    const original = turns[index];
    const prior = mode === "retry" ? original : undefined;
    const from = turns.slice(0, index);
    const capability = model.thinkingCapability;
    const choice = selection.choice;
    const reasoningMode = selection.reasoningMode ?? capability?.defaultReasoningMode;
    let attachments = selectedFiles;
    if (attachments.some(file => fileStatus(file) !== "ready")) {
      setHistoryNotice(errorMessages.FILE_UNAVAILABLE);
      fileTools.refresh();
      return;
    }
    const previousFiles = prior?.attempts.at(-1)?.files;
    if (previousFiles?.length && !attachments.length) {
      if (fileCapability && !fileTools.loaded) {
        setHistoryNotice("正在确认原回复的附件状态，稍后可重试。");
        fileTools.refresh();
        return;
      }
      if (fileCapability) attachments = previousFiles.flatMap(previous => {
        const file = fileTools.files.find(file => file.id === previous.id && fileStatus(file) === "ready" && availableForModel(file));
        return file ? [file] : [];
      });
      if (attachments.length !== previousFiles.length) {
        inflight.current = active;
        active.awaitingQuote = true;
        setBusy(true);
        try {
          if (!await confirm({ kind: "retry_without_attachments" }, signal) || signal.aborted || inflight.current !== active) return;
        } finally {
          if (inflight.current === active) {
            inflight.current = undefined;
            active.awaitingQuote = false;
            setBusy(false);
          }
        }
        attachments = [];
      }
    }
    const retryOf = prior && !temporary ? retryTarget(prior.attempts) : undefined;
    const requestWebMode = webCapability?.modes.includes("search") && !webSearchEnabled(accountUserId) ? "off" : webMode;
    const requestSearch = automaticWebMode ? requestWebMode !== "off" : undefined;
    function checkSearchPreference() {
      if (requestSearch && !webSearchEnabled(accountUserId)) throw new HistoryError("WEB_SEARCH_SETTING_CHANGED", 409);
    }
    const clearAttachmentsOnAccept = attachments.length > 0 &&
      (!fileCapability?.platform || attachments.some(file => file.modelId));
    let resolvedWebMode = requestSearch === undefined ? requestWebMode : "off";
    const attempt: Attempt = {
      id: requestId, model, role: persona, thinkingChoice: choice, thinkingVersion: capability?.version, reasoningMode, retryOf,
      answer: "", thinking: "", state: "sending", webMode: resolvedWebMode, files: attachments,
    };

    inflight.current = active;
    setBusy(true);
    let quoteId: string | undefined;
    let walletIntent = walletCharging;
    const thinkingRequest = capability ? { choice, version: capability.version, ...(reasoningMode ? { mode: reasoningMode } : {}) } : undefined;
    active.awaitingQuote = previewPrice;
    setHistoryNotice(undefined);

    let connected = false;
    let accepted = false;
    let acceptedHistory: HistoryAck | undefined;
    let hadAnswer = false;
    let submission: HistorySubmission | undefined;
    let turnShown = false;
    let targetBranch = branch.id;
    const turnId = prior?.id ?? requestId;
    const fork = mode === "edit" || (mode === "retry" && index < turns.length - 1);
    const nextTurns = [...from, { id: turnId, prompt, attempts: [...(prior?.attempts ?? []), attempt] }];
    function showTurn(sourceBranch?: string) {
      if (!turnShown) {
        if (!persistent || mode === "send") setStartedRoleRef(activeRoleRef);
        followLatest();
        setEdit(undefined);
        if (mode === "send") setDraft("");
        turnShown = true;
      }
      targetBranch = fork ? requestId : sourceBranch ?? branch.id;
      if (persistent) {
        const previous = history.detail?.branches.map(({ id }) => ({ id, turns: id === sourceBranch ? turns : [] })) ?? [];
        const updated = { id: targetBranch, turns: nextTurns };
        setBranches(fork || !previous.some(item => item.id === targetBranch) ? [...previous, updated] :
          previous.map((item) => item.id === targetBranch ? updated : item));
        setBranchId(targetBranch);
      } else if (fork) {
        setBranches((current) => [...current, { id: targetBranch, turns: nextTurns }]);
        setBranchId(targetBranch);
      } else {
        setBranches((current) => current.map((item) => item.id === targetBranch ? { ...item, turns: nextTurns } : item));
      }
    }
    const knownBranch = persistent ? history.detail?.branchId : branch.id;
    if (!previewPrice && mode === "send") showTurn(knownBranch);
    function update(apply: (current: Attempt) => Attempt) {
      const branchToUpdate = targetBranch;
      setBranches((current) => changeAttempt(current, branchToUpdate, index, requestId, apply));
    }

    const deltas = batchAttemptDeltas(() => inflight.current === active, () => active.stopping, update);

    function acknowledge(receipt: HistoryAck) {
      if (receipt.conversationId !== submission?.conversationId || typeof receipt.branchId !== "string" ||
        typeof receipt.messageId !== "string") throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
      accepted = true;
      acceptedHistory = receipt;
      void history.open({ id: receipt.conversationId }, { read: false, keepDetail: true });
      if (clearAttachmentsOnAccept) fileTools.clearSelection();
      else if (attachments.length) fileTools.keepForFollowup(attachments.map(file => file.id));
      update((entry) => ({ ...entry, accepted: true, contextOmitted: Boolean(receipt.contextOmitted),
        webContextOmitted: receipt.webContextOmitted }));
    }

    try {
      let conversationId: string | undefined;
      let revision = conversation?.revision;
      let sourceBranch = knownBranch;
      if (persistent) {
        conversationId = conversation?.id;
        if (!conversationId) {
          const created = await createConversation(account, signal);
          if (inflight.current !== active) return;
          conversationId = created.id;
          sourceBranch = created.activeBranchId;
          revision = created.revision;
          void history.open({ id: created.id }, { read: false });
        }
      }

      if (active.stopping) controller.abort();
      signal.throwIfAborted();

      const body = JSON.stringify({
        requestId, modelId: model.id, persona, timeZone: browserTimeZone(),
        thinking: thinkingRequest, retryOf,
        ...(temporary ? { temporary: true, temporaryScopeId: attachments.length ? temporaryScope.current : undefined } : {}),
        ...(requestSearch === undefined ? { webMode: requestWebMode !== "off" ? requestWebMode : undefined }
          : { searchEnabled: requestSearch }),
        attachmentIds: attachments.length ? attachments.map(file => file.id) : undefined,
        ...(persistent ? {
          history: {
            conversationId, branchId: sourceBranch, revision, mode,
            messageId: mode === "send" ? undefined : original?.id,
            prompt: mode === "retry" ? undefined : prompt,
          },
        } : { turns: makeContext(from, prompt).turns }),
      });
      const headers = { ...credentialHeaders(account), ...adminToolSelfTestHeaders(adminToolSelfTest), "Content-Type": "application/json" };
      checkSearchPreference();
      if (previewPrice) {
        const response = await fetch("/api/chat", {
          method: "POST", cache: "no-store", redirect: "error", body, signal,
          headers: { ...headers, [chatQuoteRequestHeader]: "1", ...(walletIntent ? { [walletChargeHeader]: "1" } : {}) },
        });
        const quote = await readOperationQuote(response, signal, walletIntent ? "either" : "none", quoteReview);
        if (inflight.current !== active) return;
        quoteId = quote.quoteId;
        walletIntent = quote.payment === "wallet";
        active.awaitingQuote = false;
        checkSearchPreference();
      }
      if (!turnShown || sourceBranch !== knownBranch) showTurn(sourceBranch);
      if (persistent && conversationId && sourceBranch) {
        submission = { requestId, quoteId, ...(walletIntent ? { walletCharge: true } as const : {}), prompt, conversationId, body, mode, branchId: targetBranch,
          clearAttachmentsOnAccept, draft: submittedDraft, adminToolSelfTest };
      }
      const response = await fetch("/api/chat", {
        method: "POST", cache: "no-store", redirect: "error",
        headers: { ...headers, ...(quoteId ? { [saleQuoteHeader]: quoteId } : {}), ...(walletIntent ? { [walletChargeHeader]: "1" } : {}) },
        body, signal,
      });
      const contentType = response.headers.get("Content-Type");
      if (!response.ok) {
        const failure = await httpError(response);
        if (response.status < 500 || knownAdmissionErrors.has(failure.message)) submission = undefined;
        if (!directCharging && failure.message === "WALLET_AUTHORIZATION_REQUIRED") {
          active.awaitingQuote = true;
          await confirm({ kind: "wallet_authorization" }, signal);
        }
        throw failure;
      }
      if (persistent && contentType?.startsWith("application/json")) {
        const data = await response.json() as { duplicate?: boolean; history?: HistoryAck };
        if (!data.duplicate || !data.history) throw new ChatRequestError("HISTORY_SAVE_FAILED");
        acknowledge(data.history);
        return;
      }
      if (!response.body || !contentType?.startsWith("text/event-stream")) {
        throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED", response.headers.get("CF-Ray") ?? undefined);
      }

      connected = true;
      update((entry) => ({ ...entry, state: active.stopping ? "stopping" : "waiting" }));
      for await (const chunk of readSse(response.body, signal, chatRequestBodyBytes)) {
        if (inflight.current !== active) return;
        const event = JSON.parse(chunk) as ChatStreamEvent;
        if (event.type === "error") {
          if (event.requestId !== requestId || typeof event.error !== "string") {
            throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
          }
          throw new ChatRequestError(event.error, event.requestId);
        }
        if (event.type === "meta") {
          const receiptMode = event.webMode ?? "off";
          if (fileCapability?.platform && attachments.length && (event.files?.length !== attachments.length
            || attachments.some((file, position) => event.files?.[position]?.id !== file.id))) {
            throw new ChatRequestError("FILE_UNAVAILABLE", requestId);
          }
          const modeAllowed = requestSearch === undefined
            ? receiptMode === requestWebMode || (receiptMode === "off" && isLocalClockQuestion(prompt))
            : receiptMode === "off" || (webCapability?.modes.includes(receiptMode)
              && (requestSearch || !webCapability.platform && receiptMode === "read"));
          if (accepted || !capability || event.requestId !== requestId || event.modelId !== model.id ||
            event.externalId !== model.externalId || event.thinking?.choice !== choice ||
            event.thinking.version !== capability.version || event.thinking.mode !== reasoningMode || !isChatWebMode(receiptMode) || !modeAllowed) {
            throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
          }
          resolvedWebMode = receiptMode;
          update((entry) => ({ ...entry, webMode: resolvedWebMode }));
          if (persistent) {
            const receipt = (event as { history?: HistoryAck }).history;
            if (!receipt) throw new ChatRequestError("HISTORY_SAVE_FAILED");
            acknowledge(receipt);
          } else {
            accepted = true;
            update((entry) => ({ ...entry, accepted: true }));
          }
          if (event.files) update((entry) => ({ ...entry, files: event.files }));
          continue;
        }
        if (capability && !accepted) throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
        if (event.type === "context_status") {
          update(entry => applyContextStatus(entry, event));
          continue;
        }
        if (event.type === "history_references" && persistent) {
          update(entry => ({ ...entry, historyReferences: event.references }));
        }
        if (event.type === "web_progress" && resolvedWebMode !== "off") {
          update(entry => ({ ...entry, searchPhase: event.phase }));
        }
        if (event.type === "web_tool" && resolvedWebMode !== "off") {
          update((entry) => ({ ...entry, searchPhase: undefined, liveWebCalls: updateWebCalls(entry.liveWebCalls ?? [], event.call) }));
        }
        if (event.type === "web" && resolvedWebMode !== "off") {
          update((entry) => ({ ...entry, web: event.evidence }));
        }
        if (event.type === "delta") {
          if ((event.channel !== "answer" && event.channel !== "thinking") || typeof event.text !== "string") {
            throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
          }
          if (event.channel === "answer" && event.text.trim()) hadAnswer = true;
          deltas.append(event.channel, event.text);
        }
        if (event.type === "done") {
          if (event.reason !== "stop" && event.reason !== "length") throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
          if (event.reason === "stop" && !hadAnswer) throw new ChatRequestError("PROVIDER_EMPTY_RESPONSE");
          deltas.flush();
          update((entry) => ({ ...entry, state: event.reason === "length" ? "length" : "done" }));
          return;
        }
      }
      throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
    } catch (error) {
      if (inflight.current !== active) return;
      const failure = error instanceof ChatRequestError || error instanceof HistoryError ? error : undefined;
      if (failure && isSessionIssue(failure.message)) {
        onSessionIssue(account, failure.message);
        return;
      }
      deltas.flush();
      const code = failure?.message ??
        (connected ? "PROVIDER_STREAM_INTERRUPTED" : "NETWORK_ERROR");
      const retryAfter = failure instanceof ChatRequestError ? failure.retryAfter : undefined;
      const expectedStop = controller.signal.aborted || code === "GENERATION_CANCELED";
      if (!turnShown) {
        if (!expectedStop) setHistoryNotice(quoteErrors[code] ?? historyErrorMessages[code]
          ?? generationErrorText(code, retryAfter, model?.provider) ?? historyErrorMessages.HISTORY_UNAVAILABLE);
        return;
      }
      if (expectedStop) update((entry) => ({ ...entry, state: "stopped" }));
      else update((entry) => ({ ...entry, state: code === "PROVIDER_OUTPUT_LIMIT" ? "length" : "error",
        error: code, retryAfter, correlation: failure instanceof ChatRequestError ? failure.correlation : undefined }));
      const unresolved = !accepted && submission && code !== "ROLE_CONFLICT" && code !== "ROLE_UNAVAILABLE";
      if (!accepted && !unresolved && submittedDraft !== undefined) {
        setRecoveries(current => [...current, { requestId, prompt, draft: submittedDraft,
          ...(code === "WEB_SEARCH_QUERY_REQUIRED" ? { needsSearchTopic: true } as const : {}) }]);
      }
      if (persistent) {
        if (unresolved) setRetrySubmission(submission);
        if (!accepted && !unresolved && mode === "edit" && original) setEdit({ turnId: original.id, text: prompt });
        if ((!accepted && !expectedStop) || code === "HISTORY_SAVE_FAILED") {
          setHistoryNotice(quoteErrors[code] ?? historyErrorMessages[code] ?? generationErrorText(code, retryAfter, model?.provider) ?? historyErrorMessages.HISTORY_UNAVAILABLE);
        }
      }
      if (modelErrors.has(code)) refreshModels();
    } finally {
      deltas.cancel();
      if (inflight.current === active) {
        window.clearTimeout(active.stopTimer);
        inflight.current = undefined;
        if (acceptedHistory) setPendingSave({ conversationId: acceptedHistory.conversationId, requestId });
        setBusy(false);
        setStopping(false);
        refreshFreeQuota();
        if (persistent) {
          await history.refresh(false);
          setHistoryRefresh((value) => value + 1);
        }
      }
    }
  }

  const currentRetry = useRef<(turn: Turn) => void>();
  useLayoutEffect(() => {
    currentRetry.current = (turn) => {
      const index = turns.findIndex(({ id }) => id === turn.id);
      if (index >= 0) void generate(turn.prompt, index, "retry");
    };
  });
  const retryTurn = useCallback((turn: Turn) => currentRetry.current?.(turn), []);
  const editTurn = useCallback((turn: Turn) => {
    stick.current = false;
    setEdit({ turnId: turn.id, text: turn.prompt });
  }, []);

  async function replaySubmission() {
    if (!retrySubmission || !accountContext || historyAction || inflight.current) return;
    const submission = retrySubmission;
    if (submission.adminToolSelfTest && !adminToolSelfTest) {
      setHistoryNotice("这条请求属于真实工具自测。请开启自测后继续确认，或恢复草稿。");
      return;
    }
    const controller = new AbortController();
    const active: ActiveRequest = { controller, requestId: submission.requestId, stopping: false };
    inflight.current = active;
    setReplayingSubmission(true);
    setHistoryAction(true);
    setHistoryNotice(undefined);
    let confirmed = false;
    const recoveryBranch = branches.find(item => item.id === submission.branchId);
    const recoveryIndex = recoveryBranch?.turns.findIndex(turn => turn.attempts.at(-1)?.id === submission.requestId) ?? -1;
    function update(apply: (entry: Attempt) => Attempt) {
      setBranches((current) => changeAttempt(current, submission.branchId, recoveryIndex, submission.requestId, apply));
    }
    const deltas = batchAttemptDeltas(() => inflight.current === active, () => active.stopping, update);
    update((entry) => ({ ...entry, state: "sending", error: undefined, retryAfter: undefined, correlation: undefined }));
    function accept(receipt: HistoryAck) {
      if (receipt.conversationId !== submission.conversationId) throw new HistoryError("HISTORY_SAVE_FAILED", 503);
      confirmed = true;
      void history.open({ id: receipt.conversationId }, { read: false, keepDetail: true });
      if (submission.clearAttachmentsOnAccept) fileTools.clearSelection();
      setRetrySubmission(undefined);
      update((entry) => ({ ...entry, state: active.stopping ? "stopping" : "waiting", accepted: true,
        contextOmitted: Boolean(receipt.contextOmitted), webContextOmitted: receipt.webContextOmitted }));
    }
    const { signal } = controller;
    try {
      const response = await fetch("/api/chat", {
        method: "POST", cache: "no-store", redirect: "error", signal,
        headers: { ...credentialHeaders(accountContext), ...adminToolSelfTestHeaders(submission.adminToolSelfTest),
          ...(submission.quoteId ? { [saleQuoteHeader]: submission.quoteId } : {}),
          ...(submission.walletCharge ? { [walletChargeHeader]: "1" } : {}), "Content-Type": "application/json" },
        body: submission.body,
      });
      if (!response.ok) {
        const failure = await httpError(response);
        if (response.status < 500 || knownAdmissionErrors.has(failure.message)) {
          setRetrySubmission(undefined);
          if (submission.draft !== undefined) {
            const priorDraft = submission.draft;
            setRecoveries(current => [...current, { requestId: submission.requestId, prompt: submission.prompt, draft: priorDraft }]);
          }
        }
        throw failure;
      }
      if (response.headers.get("Content-Type")?.startsWith("application/json")) {
        const data = await response.json() as { duplicate?: boolean; history?: HistoryAck };
        if (!data.duplicate || !data.history) throw new HistoryError("HISTORY_SAVE_FAILED", 503);
        accept(data.history);
      } else if (response.body && response.headers.get("Content-Type")?.startsWith("text/event-stream")) {
        for await (const chunk of readSse(response.body, signal, chatRequestBodyBytes)) {
          if (inflight.current !== active) return;
          const event = JSON.parse(chunk) as ChatStreamEvent;
          if (event.type === "error" && event.requestId === submission.requestId) throw new ChatRequestError(event.error, event.requestId);
          if (event.type === "meta" && event.requestId === submission.requestId && event.history && !confirmed) {
            accept(event.history);
            if (event.webMode) update((entry) => ({ ...entry, webMode: event.webMode }));
            if (event.files) update((entry) => ({ ...entry, files: event.files }));
            continue;
          }
          if (!confirmed) throw new HistoryError("HISTORY_SAVE_FAILED", 503);
          if (event.type === "context_status") {
            update(entry => applyContextStatus(entry, event));
            continue;
          }
          if (event.type === "delta" && typeof event.text === "string") {
            deltas.append(event.channel === "answer" ? "answer" : "thinking", event.text);
          }
          if (event.type === "history_references") update(entry => ({ ...entry, historyReferences: event.references }));
          if (event.type === "web_progress") update(entry => ({ ...entry, searchPhase: event.phase }));
          if (event.type === "web_tool") update((entry) => ({ ...entry, searchPhase: undefined, liveWebCalls: updateWebCalls(entry.liveWebCalls ?? [], event.call) }));
          if (event.type === "web") update((entry) => ({ ...entry, web: event.evidence }));
          if (event.type === "done" && (event.reason === "stop" || event.reason === "length")) {
            deltas.flush();
            update((entry) => ({ ...entry, state: event.reason === "length" ? "length" : "done" }));
            return;
          }
        }
        throw new ChatRequestError("PROVIDER_STREAM_INTERRUPTED");
      }
      if (!confirmed) throw new HistoryError("HISTORY_SAVE_FAILED", 503);
    } catch (failure) {
      if (inflight.current !== active) return;
      deltas.flush();
      const code = failure instanceof HistoryError || failure instanceof ChatRequestError ? failure.message : "NETWORK_ERROR";
      const retryAfter = failure instanceof ChatRequestError ? failure.retryAfter : undefined;
      if (controller.signal.aborted || code === "GENERATION_CANCELED") {
        update((entry) => ({ ...entry, state: "stopped" }));
        return;
      }
      update((entry) => ({ ...entry, state: "error", error: code, retryAfter }));
      if (isSessionIssue(code)) onSessionIssue(accountContext, code);
      else if (!confirmed) setHistoryNotice(historyErrorMessages[code] ?? generationErrorText(code, retryAfter, model?.provider) ?? historyErrorMessages.HISTORY_UNAVAILABLE);
    } finally {
      deltas.cancel();
      if (inflight.current === active) {
        window.clearTimeout(active.stopTimer);
        inflight.current = undefined;
        if (confirmed) setPendingSave({ conversationId: submission.conversationId, requestId: submission.requestId });
        setReplayingSubmission(false);
        setStopping(false);
        setHistoryAction(false);
        await history.refresh(false);
        setHistoryRefresh((value) => value + 1);
      }
    }
  }

  async function stop() {
    const active = inflight.current;
    if (!active || !accountContext || active.stopping) return;
    if (active.awaitingQuote) { active.controller.abort(); return; }
    active.stopping = true;
    setStopping(true);
    const account = accountContext;
    const sendStop = () => fetch("/api/chat/cancel", {
      method: "POST", cache: "no-store", redirect: "error",
      headers: { ...credentialHeaders(account), "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: active.requestId }),
      signal: AbortSignal.any([active.controller.signal, AbortSignal.timeout(4000)]),
    });

    try {
      let response = await sendStop();
      if (response.status === 404 && inflight.current === active) {
        // Admission may still be reserving this request.
        await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
        if (inflight.current !== active) return;
        response = await sendStop();
      }
      if (inflight.current !== active) return;
      if (response.ok) {
        active.stopTimer = window.setTimeout(() => active.controller.abort(), 4000);
        return;
      }
      const failure = await httpError(response);
      if (isSessionIssue(failure.message)) onSessionIssue(account, failure.message);
    } catch {
      // Disconnect locally if the cancel endpoint is unreachable.
    }

    if (inflight.current === active) active.controller.abort();
  }

  async function stopRestored(id: string) {
    if (!accountContext || remoteStopping) return;
    setRemoteStopping(id);
    try {
      await historyFetch(accountContext, "/api/chat/cancel", {
        method: "POST", body: JSON.stringify({ requestId: id }),
      });
    } catch (failure) {
      const code = failure instanceof HistoryError ? failure.message : "NETWORK_ERROR";
      if (isSessionIssue(code)) onSessionIssue(accountContext, code);
      else setHistoryNotice(failure instanceof HistoryError && failure.status === 404 ? "此请求已结束，正在读取最新状态。"
        : "未能确认停止请求。请刷新对话后重试。");
      setRemoteStopping(undefined);
    }
    await history.refresh(false);
  }

  let notice;
  if (accountStatus === "loading") notice = "正在确认登录状态…";
  else if (accountStatus === "unavailable") notice = "登录服务暂不可用。";
  else if (accountStatus === "expired") notice = <>会话已失效。<a href="/account">重新登录</a></>;
  else if (accountStatus !== "authenticated") notice = <a className="chat-login" href="/account">登录后使用聊天</a>;
  else if (models.kind === "loading") notice = "正在加载可用模型…";
  else if (models.kind === "error") notice = (
    <>
      {models.code === "NETWORK_ERROR" ? "连接失败，无法加载模型。" : errorMessages[models.code] ?? "暂时无法加载模型。"}
      {["ELIGIBILITY_REQUIRED", "CLAIM_REQUIRED"].includes(models.code) ? <a href="/account">打开账户中心</a>
        : <button type="button" className="control-button" data-variant="ghost" onClick={refreshModels}>重试加载模型</button>}
    </>
  );
  else if (temporary && !temporaryAvailable) notice = "临时聊天暂不可用。";
  else if (!temporary && historyAvailability === "checking") notice = "正在确认对话存储…";
  else if (!temporary && historyAvailability === "unavailable") notice = "暂时无法连接对话存储。可在历史侧栏重试。";
  else if (readOnlyRole) notice = conversation?.role?.status === "archived"
    ? "此角色已归档。对话目前为只读，恢复角色后可继续。"
    : "原角色已删除或不可用。此对话为只读，可查看历史或开启新对话。";
  else if (!conversation && !activeRole) notice = "所选角色已不可用。请选择角色开启新对话。";
  else if (!conversation && isCustom && historyAvailability === "disabled") notice = "自定义角色需要开启对话存储。请选择内置角色开始聊天。";
  else if (conversation?.archivedAt) notice = "已归档的对话可查看及导出。取消归档后可以继续聊天。";
  else if (selection && !model) notice = errorMessages.MODEL_UNAVAILABLE;
  else if (model && model.availability !== "ready") notice = modelAvailabilityLabel(model) + "。请选择其他模型。";
  else if (!items.length) notice = "当前没有向你的账户开放的模型。";
  else if (!model) notice = "当前没有可用于聊天的型号。";
  else if (usageError) notice = generationErrorText(usageError);
  else if (model.budgetNotice && !historyNotice && turns.at(-1)?.attempts.at(-1)?.model?.id !== model.id) notice = generationErrorText(model.budgetNotice);

  function sendDraft() {
    if (!canSend) return;
    const prompt = draft.trim();
    if (memoryIntent) {
      void memory.send(prompt, memoryIntent.scope === "conversation" ? "conversation" : undefined).then(accepted => {
        if (accepted) setDraft(current => current.trim() === prompt ? "" : current);
      });
      return;
    }
    memory.dismiss();
    void generate(prompt, turns.length, "send");
  }

  function insertVoiceText(text: string) {
    const field = draftField.current;
    if (!field || composing.current) {
      setDraft(current => current ? current + "\n" + text : text);
      return;
    }
    const { selectionStart, selectionEnd } = field;
    setDraft(current => current.slice(0, selectionStart) + text + current.slice(selectionEnd));
    window.requestAnimationFrame(() => {
      if (field !== draftField.current) return;
      if (!window.matchMedia("(pointer: coarse)").matches) field.focus({ preventScroll: true });
      const caret = selectionStart + text.length;
      field.setSelectionRange(caret, caret);
    });
  }

  function restoreDraft(recovery: RecoverableDraft) {
    setDraft(current => [recovery.draft, current].filter(Boolean).join("\n\n"));
    setRecoveries(current => current.filter(item => item.requestId !== recovery.requestId));
    window.requestAnimationFrame(() => draftField.current?.focus({ preventScroll: true }));
  }

  function leaveDraft() {
    return !draft || window.confirm("切换聊天会清除当前草稿。仍要继续吗？");
  }

  const welcome = !hasTranscript && !history.target && !startedRoleRef;
  const starting = welcome && (accountStatus === "loading" || (accountStatus === "authenticated"
    && (models.kind === "loading" || (!temporary && historyAvailability === "checking" && models.kind !== "error"))));
  const invitation = activeRoleRef === "writing" ? "想把哪段文字写得更好？"
    : activeRoleRef === "coding" ? "遇到了什么编程问题？" : "今天有什么可以帮到你？";
  const hint = activeRoleRef === "writing" ? "贴上原文，或说说想写给谁"
    : activeRoleRef === "coding" ? "描述预期结果，或粘贴报错信息" : "输入消息";
  return (
    <div className="chat-shell" data-welcome={welcome || undefined}>
      {accountContext && temporary && !showHistory && historySidebar && createPortal(
        <button className="history-control" type="button" onClick={() => setShowHistory(true)}>查看普通对话历史</button>, historySidebar)}
      {accountContext && (!temporary || showHistory) && historySidebar && createPortal(
        <ChatHistorySidebar resumeHost={welcome && !draft && !undo ? resumeHost : null} context={accountContext} currentId={history.target?.id} roles={roleOptions} busy={busy || historyAction}
          availability={historyAvailability} onAvailability={reportHistoryAvailability} refreshVersion={historyRefresh}
          onSelect={temporary ? target => { if (leaveDraft()) onOpenSavedChat(target); } : openHistory}
          onChange={updateHistory} onSessionIssue={onSessionIssue} />, historySidebar)}
      <div className="session-view live-chat">
        <div className="session-header live-chat-header" data-collapsed={siderCollapsed || undefined}>
          {conversation ? <h2 className="session-title chat-history-title" title={conversation.title}>{conversation.title}</h2> : null}
          {displayBranches.length > 1 ? (
            <div className="chat-branch-controls">
              <BranchSwitcher versions={{ ids: displayBranches.map(item => item.id), index: displayBranchIndex }}
                disabled={branchNavigationDisabled} onSelect={id => void switchBranch(id)} />
              <div className="header-role-pill chat-branch-select">
                <label htmlFor="chat-branch" className="sr-only">对话分支</label>
                <select id="chat-branch" value={displayBranchId} disabled={branchNavigationDisabled}
                  onChange={(event) => void switchBranch(event.target.value)}>
                  {displayBranches.map((item, index) => <option key={item.id} value={item.id}>{branchLabel(index)}</option>)}
                </select>
              </div>
            </div>
          ) : null}
          {renderHeaderActions({ id: activeRoleRef, name: conversation?.role?.name ?? activeRole?.name,
            disabled: busy || historyAction || history.loading || replayingSubmission },
          memoryKey ? <IconButton icon={<IconMemoryOutline16 />} className="conversation-memory-trigger" tooltip="会话记忆"
            aria-haspopup="dialog" disabled={!openMemoryManager} onClick={openMemoryManager} /> : null,
          temporaryAvailable || temporary ? <Button variant="outlined" size="s" className="temporary-chat-toggle" aria-pressed={temporary}
            disabled={busy || historyAction} onClick={() => { if (leaveDraft()) onToggleTemporary(); }}>临时聊天</Button> : null)}
        </div>

        <div className="message-scroll live-chat-scroll" ref={pane} onScroll={trackScroll}
          tabIndex={0} role="region" aria-label="消息记录">
          {persistent && history.error ? <div className="chat-history-status"><p role="alert">{history.error}</p>
            <button type="button" className="history-control" onClick={() => void history.refresh()}>刷新对话</button>
          </div> : null}
          {persistent && history.loading && !busy && !replayingSubmission ? <p className="chat-history-status" role="status">正在读取对话…</p> : null}
          {hasTranscript ? (
            <section className="message-column" ref={transcript} aria-label="当前对话">
              {persistent && !busy && history.detail?.nextCursor ?
                <button type="button" className="history-control chat-more-messages" disabled={history.loading}
                  onClick={() => void pageHistory("older")}>加载更早消息</button> : null}
              <VoicePlaybackScope context={voiceMode && (!quotaExhausted || voiceConsent.walletCharge) ? accountContext : undefined}
                scope={playbackScope} onSessionIssue={onSessionIssue} mode={voiceMode} quoteReview={quoteReview} walletCharge={voiceConsent.walletCharge}
                consented={voiceConsent.accepted && !voiceConsent.pending} onConsentRequired={requestVoiceConsent}>
                {turns.map((turn, index) => (
                  <ChatReply key={turn.id} turn={turn} busy={busy || replayingSubmission} ready={canGenerate}
                    context={accountContext} onSessionIssue={onSessionIssue}
                    voiceEnabled={Boolean(voiceMode && (!quotaExhausted || voiceConsent.walletCharge))}
                    highlighted={persistent && history.target?.messageId === turn.id}
                    highlightedAttempt={persistent && history.target?.messageId === turn.id ? history.target.attemptId : undefined}
                    onMoreAttempts={persistent ? history.moreAttempts : undefined}
                    onOpenReference={openMemorySource}
                    stopping={turn.attempts.at(-1)?.id === ((busy || replayingSubmission) && stopping ? inflight.current?.requestId : remoteStopping) &&
                      turn.attempts.length > 0}
                    onEdit={editTurn}
                    onRetry={retryTurn}
                    edit={edit?.turnId === turn.id ? {
                      text: edit.text,
                      onChange: (text) => setEdit({ turnId: turn.id, text }),
                      onCancel: () => setEdit(undefined),
                      onSubmit: () => {
                        void generate(edit.text.trim(), index, "edit");
                        draftField.current?.focus({ preventScroll: true });
                      },
                    } : undefined} />
                ))}
              </VoicePlaybackScope>
              {unsavedTurns.map(recovery => (
                <article className="user-message chat-unsent" aria-label="未发送的消息" key={recovery.requestId}>
                  <div className="user-bubble">{recovery.prompt}</div>
                  <div className="message-bottom">
                    <span>未发送</span>
                    <button type="button" className="msg-action-btn" onClick={() => restoreDraft(recovery)}>
                      {recovery.needsSearchTopic ? "补充搜索主题" : "恢复草稿"}
                    </button>
                  </div>
                </article>
              ))}
              {persistent && !busy && history.detail?.newerCursor ?
                <button type="button" className="history-control chat-more-messages" disabled={history.loading}
                  onClick={() => void pageHistory("newer")}>加载更新消息</button> : null}
            </section>
          ) : history.target && (history.loading || history.error) ? null : (
            <div className="welcome-center">
              {welcome && !temporary && activeRole ? <RoleScene key={activeRoleRef} roleId={activeRoleRef} /> : null}
              <h1 className="welcome-greeting">{temporary ? "临时聊天" : !readOnlyRole && (conversation?.role?.greeting ?? activeRole?.greeting)
                ? conversation?.role?.greeting ?? activeRole?.greeting : welcome && !isCustom ? invitation : "今天有什么可以帮到你？"}</h1>
              {temporary ? <p className="temporary-chat-note">这段聊天及其附件不会加入历史、记忆或资料空间。</p> : null}
            </div>
          )}
        </div>

        <div className="input-container">
          {undo ? <div className="chat-save-status" role="status">
            <span className="chat-notice">已开启新对话</span>
            <button className="control-button" type="button" onClick={() => void undoNewChat()}>撤销新建</button>
          </div> : null}
          {(scrolledUp || history.detail?.newerCursor) && turns.length ? (
            <button type="button" className="chat-latest" onClick={() => void jumpToLatest()}>返回最新消息 <span aria-hidden="true">↓</span></button>
          ) : null}
          {notice && !starting ? <p className="chat-notice" role="status">{notice}</p> : null}
          {historyNotice ? <p className="chat-notice" role="alert">{historyNotice}</p> : null}
          {awaitingSave ? <div className="chat-save-status">
            <p className="chat-notice" role="status">{history.error ? "暂未确认回复已保存。" : "正在确认回复是否已保存。"}</p>
            <button type="button" className="control-button" data-variant="ghost" onClick={() => void history.refresh(false)}>检查保存状态</button>
          </div> : null}
          {retrySubmission ? <button type="button" className="history-control" disabled={historyAction || readOnlyRole}
            onClick={() => void replaySubmission()}>重试同一请求</button> : null}
          {!persistent ? recoveries.map(recovery => <button type="button" className="history-control" key={recovery.requestId}
            onClick={() => restoreDraft(recovery)}>{recovery.needsSearchTopic ? "补充搜索主题" : "恢复草稿"}</button>) : null}
          {!notice && selection?.notice ? <p className="chat-notice" role="status">{selection.notice}</p> : null}
          <ChatMemoryPanel memory={memory} openConversationMemory={openMemoryManager} />
          {adminToolAvailable ? <div className="chat-context-notice">
            <button type="button" className="account-action control-button" aria-pressed={adminToolSelfTest}
              disabled={models.kind === "loading" || busy || historyAction || fileTools.mutating || Boolean(inProgress) || replayingSubmission}
              onClick={toggleAdminTools}>管理员真实工具自测</button>
          </div> : null}
          <div className="composer-shell">
            <div className="composer is-session" data-voice-enabled={Boolean(voiceMode) || undefined}
              onDragEnter={(event) => fileDrag(event, "enter")} onDragOver={(event) => fileDrag(event, "over")}
              onDragLeave={(event) => fileDrag(event, "leave")} onDrop={(event) => fileDrag(event, "drop")}>
              {draggingFile && canAttach ? <div className="attachment-drop-hint" role="status">松开以预览附件</div> : null}
              <form id="chat-composer" className="composer-textarea-wrap" ref={composerForm}
                onSubmit={(event) => { event.preventDefault(); sendDraft(); }}>
                <label className="sr-only" htmlFor="draft">消息</label>
                <textarea id="draft" className="composer-textarea" rows={2} value={draft} ref={draftField}
                  placeholder={readOnlyRole ? "此对话为只读" : welcome && !temporary && !draft ? hint : "输入消息"} disabled={readOnlyRole}
                  autoComplete="off" aria-describedby="draft-help" aria-invalid={tooLong}
                  onChange={(event) => setDraft(event.target.value)}
                  onCompositionStart={() => { composing.current = true; }}
                  onCompositionEnd={() => { composing.current = false; }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing ||
                      event.keyCode === 229 || window.matchMedia("(pointer: coarse)").matches) return;
                    event.preventDefault();
                    sendDraft();
                  }} />
                <div className="composer-mirror" aria-hidden="true">{draft + "\n"}</div>
              </form>
              <ComposerControls modelId={model?.id} searchAvailable={Boolean(webCapability)} picker={
                <ModelPicker models={items} selectedId={selection?.model.id ?? null} selectedModel={selection?.model}
                  free={usage?.mode === "free" ? {
                    modelId: usage.freeModelId, thinking: usage.thinking, exhausted: quotaExhausted, walletCharging,
                  } : undefined}
                  disabled={busy || historyAction || accountStatus !== "authenticated" || models.kind === "loading"}
                  onSelect={(id) => {
                    const item = items.find((entry) => entry.id === id);
                    if (item?.availability === "ready") {
                      if (item.id !== model?.id && stagedFile?.modelId) setStagedFile(undefined);
                      setSelection((previous) => selectModel(previous, item, usage, webSearchEnabled(accountUserId), walletCharging));
                    }
                  }}
                  thinking={{
                    capability: ready ? model?.thinkingCapability : undefined, value: ready ? selection?.choice ?? "default" : "default",
                    disabled: busy || !ready, reasoningMode: selection?.reasoningMode,
                    onReasoningModeChange: reasoningMode => setSelection(previous => previous && { ...previous, reasoningMode }),
                    onChange: choice => setSelection(previous => previous && { ...previous, choice, notice: undefined }),
                  }} />
              } leading={webCapability ? <WebSearchToggle capability={webCapability} value={webMode} disabled={busy || !canGenerate}
                    onChange={(webMode) => {
                      if (accountUserId && webCapability.modes.includes("search") && (webMode === "off" || webMode === "search")) {
                        try {
                          if (webMode === "off") localStorage.setItem(webSearchPreferenceKey(accountUserId), "off");
                          else localStorage.removeItem(webSearchPreferenceKey(accountUserId));
                        } catch { /* The setting still applies to this chat. */ }
                      }
                      setSelection((previous) => previous && { ...previous, webMode });
                    }} /> : toolsAvailable && model?.webCapability?.status === "unsupported"
                    ? <span className="chat-model-name">此模型不支持智能搜索</span> : null}>
                  {voiceMode && accountContext ? <VoiceInput key={accountContext + playbackScope + voiceMode} context={accountContext}
                    mode={voiceMode} quoteReview={quoteReview} walletCharge={voiceConsent.walletCharge}
                    spectrumHost={composerForm}
                    disabled={(quotaExhausted && !voiceConsent.walletCharge) || busy || historyBlocked || replayingSubmission || Boolean(inProgress)}
                    consented={voiceConsent.accepted && !voiceConsent.pending} onConsentRequired={requestVoiceConsent}
                    onTranscript={insertVoiceText} onBusyChange={setVoiceBusy} onSessionIssue={onSessionIssue} /> : null}
                  {uploadCapability ? <AttachmentPicker disabled={!canAddFile} capability={uploadCapability} onFile={selectFile}
                    onLibraryFile={!temporary && canAddFile && uploadCapability.platform && accountContext ? file => void attachFromLibrary([file]) : undefined}
                    libraryContext={accountContext} /> : null}
                  <ComposerSend active={Boolean(busy || replayingSubmission || inProgress)}
                    disabled={busy || replayingSubmission || inProgress ? stopping || Boolean(remoteStopping) : !canSend}
                    onStop={() => busy || replayingSubmission ? void stop() : inProgress && void stopRestored(inProgress.id)} />
              </ComposerControls>
              <AttachmentPanel files={fileTools.files} selected={selectedFiles}
                selectable={Boolean(fileCapability)} availableForModel={availableForModel}
                saving={fileTools.saving} notice={pendingFile && pendingFile.adminToolSelfTest !== adminToolSelfTest && pendingFile.phase !== "canceling"
                  ? "请切回开始上传时的工具自测状态再继续。"
                  : pendingFile?.chunked && !retrySupportsModel && pendingFile.phase !== "canceling"
                    ? "此上传适用于原模型。请切回原模型继续，或取消本次上传。" : fileTools.notice}
                disabled={busy || historyAction || fileTools.mutating}
                onRead={accountContext && conversation ? file => setReadingFile({ id: file.id, context: accountContext,
                  conversationId: conversation.id }) : undefined}
                onSelect={fileTools.toggle} onDelete={id => void removeFile(id)} onCancel={fileTools.cancel} onRefresh={fileTools.refresh}
                onRetry={pendingFile && retrySupportsModel && canAttach && pendingFile.phase !== "canceling"
                  ? () => void uploadFile(pendingFile.file, pendingFile.requestId) : undefined}
                retryLabel={pendingFile?.phase === "processing" ? "检查处理状态" : pendingFile?.chunked ? "继续上传" : undefined}
                onCancelRetry={pendingFile?.chunked ? () => void cancelPendingFile() : undefined} />
              {preparingVideo ? <button type="button" className="msg-action-btn" onClick={() => {
                videoPreparation.current?.abort();
                fileTools.setNotice("已取消视频取样。");
              }}>取消视频取样</button> : null}
              {stagedFile && uploadCapability && stagedFile.modelId === uploadModelId ? <AttachmentPreview
                file={stagedFile.file} capability={uploadCapability} adminToolSelfTest={adminToolSelfTest}
                platformToolsSponsored={platformToolsSponsored && uploadCapability.platform === true && !uploadCapability.localReadOnly}
                onClose={() => setStagedFile(undefined)} onConfirm={() => {
                  setStagedFile(undefined);
                  void uploadFile(stagedFile.file);
                }} /> : null}
              {localTextFile && readingFile ? <LocalAttachmentText key={readingFile.id} context={readingFile.context}
                conversationId={readingFile.conversationId} file={localTextFile} onClose={() => setReadingFile(undefined)}
                onError={error => {
                  if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(readingFile.context, error.message);
                }} /> : null}
            </div>
            <div className="chat-composer-help">
              {starting && notice ? <p className="chat-notice" role="status">{notice}</p> : null}
              {billing ? <p className="chat-billing" role="status">
                {quotaExhausted ? "本月免费额度已用完。" : ""}{billing}
              </p> : null}
              {accountContext && ready ? <label className="ds-quote-choice">
                <input type="checkbox" checked={previewPrice} disabled={busy || voiceBusy || replayingSubmission}
                  onChange={event => setQuoteContext(event.currentTarget.checked ? accountContext : undefined)} />
                发送和使用语音前查看参考报价
              </label> : null}
              <p id="draft-help" className="caveat" role={tooLong ? "status" : undefined}>
                {tooLong ? errorMessages.INPUT_LIMIT : !temporary && historyAvailability === "disabled" ? "对话与分支仅保留在当前页面，刷新后清空。" : null}
              </p>
              {usage?.mode === "free" && freeModel ? (
                <details className="chat-limits">
                  <summary>免费用量说明</summary>
                  {currentQuota ? <p>本月已用 {currentQuota.questions} / {currentQuota.questionLimit} 条消息 ·{" "}
                    {currentQuota.tokens.toLocaleString("zh-CN")} / {currentQuota.tokenLimit.toLocaleString("zh-CN")} Token</p>
                    : <p>每月 {dsUsagePolicy.monthlyFree.questions} 条消息 · {dsUsagePolicy.monthlyFree.billedTokens.toLocaleString("zh-CN")} Token</p>}
                </details>
              ) : null}
            </div>
          </div>
        </div>
        {welcome && persistent ? <div className="resume-host" ref={setResumeHost} /> : null}
      </div>
      {hasTranscript ? <ReadingOutline pane={pane} busy={busy} turns={turns} key={displayBranchId} /> : null}
      {operationDialog}
      {voiceMode && voiceNoticeOpen && !voiceConsent.accepted ? <VoicePrivacyNotice
        mode={voiceMode} pending={voiceConsent.pending} error={voiceConsent.error}
        onAccept={() => {
          void voiceConsent.accept().then(accepted => { if (accepted) setVoiceNoticeOpen(false); });
        }} onDismiss={() => {
          setVoiceNoticeOpen(false);
          voiceConsent.clearError();
        }} /> : null}
      {accountContext && memoryKey && memoryDetail && memoryManager === memoryKey ? <ConversationMemoryDialog
        key={memoryKey} context={accountContext} conversationId={memoryDetail.conversation.id} branchId={memoryDetail.branchId}
        title={memoryDetail.conversation.title} historyRevision={memoryDetail.conversation.revision}
        branchLabel={branchLabel(memoryDetail.branches.findIndex(branch => branch.id === memoryDetail.branchId))}
        archived={Boolean(memoryDetail.conversation.archivedAt)} sourceAnchor={memorySourceAnchor}
        onClose={() => setMemoryManager(undefined)} onOpenSource={openMemorySource} onSessionIssue={onSessionIssue} /> : null}
    </div>
  );
}
