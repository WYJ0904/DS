import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatFile } from "../server/contracts/ds-files";
import { cancelChatFileUpload, deleteChatFile, fileErrors, fileLimitMessage, fileStatus, fileUploadLimit, fileUploadProblem,
  loadChatFiles, uploadChatFile, uploadChunkedChatFile, type FileUploadCapability, type UploadProgress } from "./ChatFiles";
import type { LibraryFile } from "../server/contracts/ds-library";
import { videoSourceFormat } from "../server/contracts/ds-video";
import type { VideoUploadParts } from "./video-evidence";
import { attachLibraryFile, uploadLibraryFile } from "./library-api";
import { HistoryError } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { requestOperationQuote, quoteErrors, type OperationQuoteReview } from "./operation-quote";

interface AttachmentSnapshot {
  context: string;
  conversationId: string;
  files: ChatFile[];
  selected: ChatFile[];
}

interface AttachmentNotice {
  context: string | undefined;
  conversationId: string | undefined;
  message: string;
}

interface UploadRetry {
  context: string;
  conversationId: string;
  modelId?: string;
  requestId: string;
  file: File;
  chunked: boolean;
  adminToolSelfTest: boolean;
  libraryId?: string;
  original?: File;
  temporary?: boolean;
  videoParts?: VideoUploadParts;
  videoQuestion?: string;
  videoIndex?: number;
  videoPayload?: File;
  videoPrimary?: ChatFile;
  acknowledged: boolean;
  walletQuotePending?: true;
  phase: "interrupted" | "processing" | "canceling";
}

interface ActiveUpload {
  controller: AbortController;
  cancelRequested: boolean;
}

async function uploadAfterQuota<T>(context: string, firstId: string, scope: {
  conversationId: string; modelId?: string; name: string; bytes: number; libraryId?: string;
}, signal: AbortSignal, walletCharging: boolean, quoteReview: OperationQuoteReview,
run: (id: string, obtainQuote?: () => Promise<string>) => Promise<T>, walletQuotePending = false) {
  const { modelId, ...file } = scope;
  const offer = (requestId: string, modelId: string) => () => requestOperationQuote(context,
    { ...file, requestId, modelId, activity: "file_upload", payment: "wallet" }, signal, quoteReview);
  if (walletQuotePending && walletCharging && modelId) return run(firstId, offer(firstId, modelId));
  try {
    return await run(firstId);
  } catch (error) {
    if (!walletCharging || !modelId || !(error instanceof HistoryError)
      || error.message !== "FREE_MONTHLY_LIMIT" || error.status !== 429) throw error;
    const requestId = crypto.randomUUID();
    return run(requestId, offer(requestId, modelId));
  }
}

export function useChatFiles(
  context: string | undefined, conversationId: string | undefined,
  onSessionIssue: (context: string, issue: SessionIssue) => void,
  quoteReview: OperationQuoteReview, adminToolSelfTest = false, walletCharging = false,
) {
  const [snapshot, setSnapshot] = useState<AttachmentSnapshot>();
  const [saving, setSaving] = useState<UploadProgress>();
  const [mutating, setMutating] = useState(false);
  const [scopedNotice, setScopedNotice] = useState<AttachmentNotice>();
  const [retry, setRetry] = useState<UploadRetry>();
  const [version, setVersion] = useState(0);
  const operation = useRef<ActiveUpload>();
  const activeContext = useRef(context);
  const current = snapshot?.context === context && snapshot?.conversationId === conversationId ? snapshot : undefined;
  const files = current?.files ?? [];
  const selected = current?.selected ?? [];
  const notice = scopedNotice?.context === context && scopedNotice?.conversationId === conversationId ? scopedNotice?.message : undefined;

  function setNotice(message: string | undefined, target = conversationId) {
    setScopedNotice(message === undefined ? undefined : { context, conversationId: target, message });
  }

  useEffect(() => {
    activeContext.current = context;
    return () => {
      activeContext.current = undefined;
      operation.current?.controller.abort();
    };
  }, [context]);

  useEffect(() => {
    setScopedNotice(previous => previous?.context === context && previous?.conversationId === conversationId ? previous : undefined);
    setRetry(previous => previous?.context === context ? previous : undefined);
  }, [conversationId, context]);

  useEffect(() => {
    if (!context || !conversationId || mutating) return;
    const controller = new AbortController();
    loadChatFiles(context, conversationId, controller.signal, adminToolSelfTest).then((files) => {
      if (controller.signal.aborted) return;
      setSnapshot(previous => ({
        context, conversationId, files, selected: previous?.context === context && previous.conversationId === conversationId
          ? previous.selected.map(file => files.find(item => item.id === file.id) ?? { ...file, status: "unknown" })
          : [],
      }));
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && error instanceof HistoryError && isSessionIssue(error.message)) {
        onSessionIssue(context, error.message);
      }
    });
    return () => controller.abort();
  }, [context, conversationId, mutating, onSessionIssue, version, adminToolSelfTest]);

  function refresh() {
    setVersion(value => value + 1);
  }

  function toggle(id: string) {
    setSnapshot(previous => {
      if (!previous || previous.context !== context || previous.conversationId !== conversationId) return previous;
      if (previous.selected.some(file => file.id === id)) {
        return { ...previous, selected: previous.selected.filter(file => file.id !== id) };
      }
      const available = previous.files.find(file => file.id === id && fileStatus(file) === "ready");
      if (!available) return previous;
      return { ...previous, selected: [...previous.selected, available] };
    });
  }

  const clearSelection = useCallback(() => {
    setSnapshot(previous => previous?.selected.length ? { ...previous, selected: [] } : previous);
  }, []);

  function keepForFollowup(ids: readonly string[]) {
    setSnapshot(previous => {
      if (!previous || previous.context !== context || previous.conversationId !== conversationId || previous.selected.length) return previous;
      const selected = ids.flatMap(id => {
        const file = previous.files.find(item => item.id === id && !item.modelId && fileStatus(item) === "ready");
        return file ? [file] : [];
      });
      return selected.length ? { ...previous, selected } : previous;
    });
  }

  function saveFile(account: string, id: string, file: ChatFile, autoSelect: boolean) {
    if (activeContext.current !== account) return;
    setSnapshot(previous => {
      const scoped = previous?.context === account && previous.conversationId === id ? previous : { files: [], selected: [] };
      const files = [file, ...scoped.files.filter(item => item.id !== file.id)];
      const selected = scoped.selected.map(item => item.id === file.id ? file : item);
      if (autoSelect && fileStatus(file) === "ready" &&
        !selected.some(item => item.id === file.id)) {
        selected.push(file);
      }
      return { context: account, conversationId: id, files, selected };
    });
  }

  function reportFailure(account: string, error: unknown, target = conversationId) {
    if (activeContext.current !== account) return;
    const code = error instanceof HistoryError ? error.message : "FILE_UPLOAD_UNKNOWN";
    if (isSessionIssue(code)) onSessionIssue(account, code);
    else setNotice(fileErrors[code] ?? quoteErrors[code] ?? "暂时无法完成附件操作，请刷新附件列表。", target);
  }

  async function cancelStaged(staged: UploadRetry) {
    const { context, conversationId, requestId } = staged;
    try {
      const activeId = staged.videoParts?.[staged.videoIndex ?? 0]?.id ?? requestId;
      const result = await cancelChatFileUpload(context, conversationId, activeId, adminToolSelfTest);
      if (activeContext.current !== context) return;
      const groupPrimary = staged.videoPrimary ?? (staged.videoParts && staged.videoParts.length > 1 && activeId === requestId
        && result.file?.status === "ready" ? result.file : undefined);
      if (result.file && !groupPrimary) {
        saveFile(context, conversationId, result.file, false);
      }
      if (groupPrimary) {
        const removed = await deleteChatFile(context, conversationId, requestId, adminToolSelfTest);
        saveFile(context, conversationId, removed, false);
        setRetry(undefined);
        setNotice("已取消本次上传。", conversationId);
        return;
      }
      if (result.upload.state === "canceled" || result.upload.state === "expired") {
        setRetry(undefined);
        setNotice(result.file?.status === "delete_pending" ? fileErrors.FILE_DELETE_PENDING : "已取消本次上传。", conversationId);
      } else if (result.upload.state === "complete") {
        setRetry(undefined);
        setNotice("附件已完成处理，可在附件列表查看或删除。", conversationId);
      } else {
        setRetry({ ...staged, phase: "canceling" });
        setNotice("服务器尚未确认取消，请重试取消。", conversationId);
      }
    } catch (error) {
      if (activeContext.current !== context) return;
      if (error instanceof HistoryError && isSessionIssue(error.message)) {
        onSessionIssue(context, error.message);
      } else if (error instanceof HistoryError && (error.status === 404 || error.status === 410)) {
        if (staged.videoPrimary) {
          try {
            const removed = await deleteChatFile(context, conversationId, requestId, adminToolSelfTest);
            saveFile(context, conversationId, removed, false);
          } catch {
            setRetry({ ...staged, phase: "canceling" });
            setNotice("服务器尚未确认取消，请重试取消。", conversationId);
            return;
          }
        }
        setRetry(undefined);
        setNotice("已停止上传。未完成的服务器暂存会在到期后清理。", conversationId);
      } else {
        setRetry({ ...staged, phase: "canceling" });
        setNotice("服务器尚未确认取消，请重试取消。", conversationId);
      }
    }
  }

  async function upload(file: File, modelId: string | undefined, capability: FileUploadCapability,
    ensureConversation: (signal: AbortSignal) => Promise<string>, previousId?: string,
    options?: { original?: File; libraryId?: string; temporary?: boolean; videoParts?: VideoUploadParts; videoQuestion?: string }) {
    if (!context || operation.current || mutating) return;
    const previous = previousId && retry?.requestId === previousId ? retry : undefined;
    if (previous && previous.adminToolSelfTest !== adminToolSelfTest) return;
    const videoParts = previous?.videoParts ?? options?.videoParts;
    const problem = videoParts ? undefined : fileUploadProblem(file, capability);
    if (problem) {
      setNotice(problem);
      return;
    }
    const controller = new AbortController();
    const active = { controller, cancelRequested: false };
    operation.current = active;
    setMutating(true);
    setNotice(undefined);
    setRetry(undefined);
    setSaving({ name: file.name });
    const requestId = previousId ?? crypto.randomUUID();
    const acknowledged = Boolean(previous?.acknowledged);
    const resume = previous?.phase === "processing" ? "status" : previous ? acknowledged ? "confirmed" : "unknown" : "new";
    let pending: UploadRetry | undefined;
    try {
      const conversationId = await ensureConversation(controller.signal);
      controller.signal.throwIfAborted();
      const staged: UploadRetry = { context, conversationId, modelId, requestId, file, chunked: Boolean(capability.chunkBytes),
        adminToolSelfTest, acknowledged, phase: "interrupted" };
      pending = staged;
      staged.temporary = previous?.temporary ?? options?.temporary;
      staged.videoParts = videoParts;
      staged.videoQuestion = previous?.videoQuestion ?? options?.videoQuestion;
      staged.videoIndex = previous?.videoIndex ?? 0;
      staged.videoPayload = previous?.videoPayload;
      staged.videoPrimary = previous?.videoPrimary;
      let libraryId = staged.temporary ? undefined : previous?.libraryId ?? options?.libraryId;
      const original = previous?.original ?? options?.original ?? file;
      staged.original = original;
      const video = videoSourceFormat(file.name);
      if (capability.platform && !libraryId && !staged.temporary) {
        try {
          const saved = await uploadLibraryFile(context, original, requestId, controller.signal,
            progress => setSaving({ name: original.name, progress }), true);
          libraryId = saved.id;
        } catch (error) {
          if (!(error instanceof HistoryError) || !["LIBRARY_UNAVAILABLE", "LIBRARY_DISABLED"].includes(error.message) && error.status !== 404) throw error;
        }
      }
      staged.libraryId = libraryId;
      let result: ChatFile | undefined;
      const uploaded = (progress: UploadProgress) => {
        staged.acknowledged = true;
        if (!controller.signal.aborted) setSaving(progress);
      };
      if (videoParts && capability.chunkBytes && modelId !== undefined) {
        const { prepareVideoUpload } = await import("./video-evidence");
        for (let index = staged.videoIndex; index < videoParts.length; index++) {
          const part = videoParts[index];
          staged.videoIndex = index;
          if (!staged.videoPayload) {
            setSaving({ name: file.name, phase: "processing", progress: index / videoParts.length });
            staged.videoPayload = await prepareVideoUpload(original, controller.signal, staged.videoQuestion, part.batch);
          }
          const current = await uploadChunkedChatFile(context, conversationId, modelId, part.id, staged.videoPayload,
            capability.chunkBytes, index === (previous?.videoIndex ?? 0) ? resume : "new", controller.signal,
            state => uploaded({ ...state, progress: (index + (state.progress ?? 1)) / videoParts.length }), adminToolSelfTest, libraryId);
          if (!current || fileStatus(current) !== "ready") break;
          if (index === 0) staged.videoPrimary = current;
          staged.videoPayload = undefined;
          staged.acknowledged = false;
          if (index === videoParts.length - 1) result = staged.videoPrimary;
        }
      } else {
        result = await uploadAfterQuota(context, requestId, { conversationId, modelId, name: file.name, bytes: file.size, libraryId },
          controller.signal, walletCharging && !adminToolSelfTest && capability.platform === true && !video, quoteReview, async (id, obtainQuote) => {
            const restarted = staged.requestId !== id;
            staged.requestId = id;
            if (restarted) staged.acknowledged = false;
            if (libraryId && modelId && !video) {
              return attachLibraryFile(context, libraryId, conversationId, modelId, id, controller.signal, await obtainQuote?.());
            }
            if (capability.chunkBytes && modelId !== undefined) {
              staged.walletQuotePending = obtainQuote ? true : undefined;
              return uploadChunkedChatFile(context, conversationId, modelId, id, file, capability.chunkBytes, restarted ? "new" : resume,
                controller.signal, uploaded, adminToolSelfTest, libraryId, obtainQuote);
            }
            return uploadChatFile(context, conversationId, modelId, id, file, controller.signal,
              progress => setSaving({ name: file.name, progress }), adminToolSelfTest, await obtainQuote?.());
          }, previous?.walletQuotePending);
      }
      controller.signal.throwIfAborted();
      if (activeContext.current !== context) return;
      if (result) {
        saveFile(context, conversationId, result, !capability.localReadOnly);
        if (capability.localReadOnly) setNotice("文字已提取。请打开附件列表查看。", conversationId);
        if (staged.chunked && fileStatus(result) !== "ready") {
          const messages: Partial<Record<ChatFile["status"], string>> = {
            processing: fileErrors.FILE_BUSY,
            unknown: fileErrors.FILE_UPLOAD_UNKNOWN,
            failed: fileErrors.FILE_UPLOAD_FAILED,
          };
          setNotice(messages[result.status] ?? fileErrors.FILE_UNAVAILABLE, conversationId);
        }
      } else {
        setRetry({ ...pending, phase: "processing" });
        setNotice("「" + file.name + "」已送交处理，可以检查处理状态。", conversationId);
      }
    } catch (error) {
      if (activeContext.current !== context) return;
      const target = pending?.conversationId ?? conversationId;
      if (controller.signal.aborted) {
        if (!active.cancelRequested) return;
        if (pending?.chunked) await cancelStaged(pending);
        else setNotice("已取消等待。请检查附件列表确认供应商处理状态。", target);
        return;
      }
      const code = error instanceof HistoryError ? error.message
        : error instanceof Error && "code" in error ? String(error.code) : "FILE_UPLOAD_UNKNOWN";
      if (code.startsWith("VIDEO_")) {
        setNotice(fileErrors[code] ?? fileErrors.VIDEO_DECODE_UNAVAILABLE, target);
        if (pending?.videoPrimary) setRetry({ ...pending, phase: "interrupted" });
        return;
      }
      if (pending?.walletQuotePending && pending.acknowledged && ["PRICE_QUOTE_CANCELED", "PRICE_QUOTE_EXPIRED"].includes(code)) {
        setRetry(pending);
        reportFailure(context, error, target);
        return;
      }
      const recoverable = code === "FILE_UPLOAD_UNKNOWN" || code === "FILE_UPLOAD_INCOMPLETE" || code === "FILE_UPLOAD_BUSY"
        || (pending?.chunked && code === "HISTORY_UNAVAILABLE");
      if (pending?.chunked && code === "FILE_CHUNK_CONFLICT") {
        setRetry({ ...pending, phase: "canceling" });
        setNotice(fileErrors.FILE_CHUNK_CONFLICT, target);
        return;
      }
      if (pending && recoverable) {
        setRetry(pending);
        if (pending.chunked) {
          setNotice(code === "FILE_UPLOAD_BUSY" || code === "FILE_UPLOAD_INCOMPLETE" ? fileErrors[code]
            : "「" + file.name + "」上传中断。可以从服务器确认的位置继续。", target);
          return;
        }
      }
      if (pending?.videoPrimary) setRetry({ ...pending, phase: "canceling" });
      const limit = fileUploadLimit(file, capability);
      if (code === "FILE_LIMIT" && error instanceof HistoryError && error.status === 429) {
        setNotice("暂存或上传次数已达上限。请检查未完成的上传或稍后重试。", target);
      } else if (code === "FILE_LIMIT" && limit !== undefined) setNotice(fileLimitMessage(limit), target);
      else reportFailure(context, error, target);
    } finally {
      operation.current = undefined;
      setMutating(false);
      setSaving(undefined);
    }
  }

  async function attach(source: LibraryFile, modelId: string, ensureConversation: (signal: AbortSignal) => Promise<string>) {
    if (!context || operation.current || mutating) return;
    const controller = new AbortController();
    operation.current = { controller, cancelRequested: false };
    setMutating(true);
    setSaving({ name: source.name, phase: "processing" });
    setNotice(undefined);
    let destination = conversationId;
    try {
      const target = await ensureConversation(controller.signal);
      destination = target;
      controller.signal.throwIfAborted();
      const file = await uploadAfterQuota(context, crypto.randomUUID(),
        { conversationId: target, modelId, name: source.name, bytes: source.bytes, libraryId: source.id },
        controller.signal, walletCharging && !adminToolSelfTest, quoteReview,
        async (id, obtainQuote) => attachLibraryFile(context, source.id, target, modelId, id, controller.signal, await obtainQuote?.()));
      saveFile(context, target, file, true);
      if (fileStatus(file) !== "ready") setNotice(fileErrors.FILE_BUSY, target);
    } catch (error) {
      if (!controller.signal.aborted) reportFailure(context, error, destination);
    } finally {
      operation.current = undefined;
      setMutating(false);
      setSaving(undefined);
    }
  }

  async function remove(id: string) {
    if (!context || !conversationId || mutating) return;
    const file = files.find(item => item.id === id);
    if (!file || !await quoteReview.confirm({ kind: "action", title: "删除附件？", label: "删除", danger: true,
      detail: file.localTextAvailable ? file.name : `将删除「${file.name}」及其供应商副本。`,
    }, new AbortController().signal) || activeContext.current !== context) return;
    setMutating(true);
    setNotice(undefined);
    try {
      const result = await deleteChatFile(context, conversationId, id, adminToolSelfTest);
      if (activeContext.current !== context) return;
      saveFile(context, conversationId, result, false);
      setNotice(result.status === "deleted" ? "附件已删除。" : fileErrors.FILE_DELETE_PENDING);
    } catch (error) {
      reportFailure(context, error);
    } finally {
      setMutating(false);
    }
  }

  const pending = retry && retry.context === context && retry.conversationId === conversationId ? retry : undefined;

  async function cancelRetry() {
    if (!pending?.chunked || mutating || operation.current) return;
    setMutating(true);
    try {
      await cancelStaged(pending);
    } finally {
      setMutating(false);
    }
  }

  function cancel() {
    const active = operation.current;
    if (!active || active.cancelRequested) return;
    active.cancelRequested = true;
    active.controller.abort();
  }

  return {
    files, selected, loaded: Boolean(current), saving, notice, setNotice, mutating,
    retry: pending, refresh, toggle, upload, attach, remove, clearSelection, keepForFollowup, cancel, cancelRetry,
  };
}
