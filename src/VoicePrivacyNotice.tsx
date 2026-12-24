import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  productionVoiceConsentVersion, type ProductionVoiceConsent, type VoiceCapability,
} from "../server/contracts/ds-voice";
import { credentialHeaders } from "./chat-history-api";
import { dsPrivacyFirstVersion, dsPrivacyPath } from "./DsPrivacyPolicy";
import "./voice-privacy.css";

type VoiceMode = VoiceCapability["mode"];
type CapabilityState = { scope: string; value?: VoiceCapability; productionAccepted?: boolean };
type ConsentUpdate = { scope: string; pending: boolean; error?: string };

function parseCapability(data: Partial<VoiceCapability>): VoiceCapability | undefined {
  if (data?.enabled !== true) return;
  if (data.mode === "synthetic") return { enabled: true, mode: "synthetic" };
  if (data.mode === "production" && data.consentVersion === productionVoiceConsentVersion && typeof data.consentAccepted === "boolean") {
    return { enabled: true, mode: "production", consentVersion: data.consentVersion, consentAccepted: data.consentAccepted,
      ...(data.walletCharge === true ? { walletCharge: true } : {}) };
  }
}

export function useVoicePrivacyConsent(scope: string | undefined, page: "chat" | "settings" | undefined) {
  const [capability, setCapability] = useState<CapabilityState>();
  const [acceptedPreview, setAcceptedPreview] = useState<string>();
  const [update, setUpdate] = useState<ConsentUpdate>();
  const read = useRef<AbortController>();
  const mutation = useRef<AbortController>();
  const observe = page !== undefined;
  const current = capability?.scope === scope ? capability?.value : undefined;
  const accepted = current?.mode === "production" ? current.consentAccepted :
    current?.mode === "synthetic" && acceptedPreview === scope;
  const productionAccepted = capability?.scope === scope && capability?.productionAccepted === true;
  const canRevoke = accepted || productionAccepted;
  const pending = update?.scope === scope && Boolean(update?.pending);
  const error = update?.scope === scope ? update?.error : undefined;

  useLayoutEffect(() => {
    setAcceptedPreview(current => current === scope ? current : undefined);
    setCapability(current => current?.scope === scope ? current : undefined);
    setUpdate(current => current?.scope === scope ? current : undefined);
    return () => {
      read.current?.abort();
      mutation.current?.abort();
      mutation.current = undefined;
    };
  }, [scope]);

  useEffect(() => {
    if (!scope || !observe || mutation.current) return;
    const request = new AbortController();
    read.current = request;
    void fetch("/api/voice", {
      headers: credentialHeaders(scope), cache: "no-store", redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
    }).then(async response => {
      const value = response.ok ? parseCapability(await response.json() as Partial<VoiceCapability>) : undefined;
      if (!request.signal.aborted) setCapability(previous => ({
        scope, value, productionAccepted: value?.mode === "production" ? value.consentAccepted
          : previous?.scope === scope ? previous.productionAccepted : undefined,
      }));
    }).catch(() => {
      if (!request.signal.aborted) setCapability(previous => ({
        scope, productionAccepted: previous?.scope === scope ? previous.productionAccepted : undefined,
      }));
    });
    return () => {
      request.abort();
      if (read.current === request) read.current = undefined;
    };
  }, [scope, observe]);

  const readConsentOnly = page === "settings" && capability?.scope === scope && capability?.value === undefined
    && capability?.productionAccepted === undefined;
  useEffect(() => {
    if (!scope || !readConsentOnly || mutation.current) return;
    const request = new AbortController();
    void fetch("/api/voice/consent", {
      headers: credentialHeaders(scope), cache: "no-store", redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
    }).then(async response => {
      if (!response.ok) return;
      const result = await response.json() as Partial<ProductionVoiceConsent>;
      if (request.signal.aborted || result?.version !== productionVoiceConsentVersion || typeof result.accepted !== "boolean") return;
      setCapability(previous => previous?.scope === scope && previous.value === undefined
        ? { ...previous, productionAccepted: result.accepted } : previous);
    }).catch(() => undefined);
    return () => request.abort();
  }, [scope, readConsentOnly]);

  const persist = useCallback(async (next: boolean) => {
    if (!scope || mutation.current || (next && !current)) return false;
    if (current?.mode === "synthetic") {
      setAcceptedPreview(next ? scope : undefined);
      return true;
    }
    if (current?.mode !== "production" && (next || !productionAccepted)) return false;

    const action = new AbortController();
    mutation.current = action;
    // A capability read started before this write cannot overwrite the acknowledgment.
    read.current?.abort();
    setUpdate({ scope, pending: true });
    try {
      const response = await fetch("/api/voice/consent", {
        method: "POST",
        body: JSON.stringify({ version: productionVoiceConsentVersion, accepted: next } satisfies ProductionVoiceConsent),
        headers: { ...credentialHeaders(scope), "Content-Type": "application/json" },
        cache: "no-store", redirect: "error",
        signal: AbortSignal.any([action.signal, AbortSignal.timeout(12_000)]),
      });
      if (!response.ok) throw new Error("VOICE_CONSENT_WRITE_FAILED");
      const receipt = await response.json() as Partial<ProductionVoiceConsent>;
      if (receipt?.version !== productionVoiceConsentVersion || receipt.accepted !== next) throw new Error("VOICE_CONSENT_RECEIPT_INVALID");
      if (action.signal.aborted) return false;
      setCapability({
        scope, productionAccepted: next,
        value: current?.mode === "production" ? { ...current, consentAccepted: next } : current,
      });
      setUpdate(undefined);
      return true;
    } catch {
      if (!action.signal.aborted) {
        if (!next) setCapability(previous => previous?.scope === scope && previous.value?.mode === "production"
          ? { ...previous, value: { ...previous.value, consentAccepted: false } } : previous);
        setUpdate({ scope, pending: false, error: next ? "未能确认语音同意，请重试。" : "未能确认撤回语音同意，请重试。" });
      }
      return false;
    } finally {
      if (mutation.current === action) mutation.current = undefined;
    }
  }, [current, productionAccepted, scope]);

  const invalidate = useCallback(() => {
    setCapability(previous => previous?.scope === scope && previous?.value?.mode === "production"
      ? { ...previous, productionAccepted: false, value: { ...previous.value, consentAccepted: false } } : previous);
  }, [scope]);
  const clearError = useCallback(() => setUpdate(previous => previous?.pending ? previous : undefined), []);
  const walletCharge = current?.mode === "production" && current.walletCharge === true;
  return useMemo(() => ({
    mode: current?.mode, walletCharge, accepted, canRevoke, pending, error,
    accept: () => persist(true), revoke: () => persist(false), invalidate, clearError,
  }), [current?.mode, walletCharge, accepted, canRevoke, pending, error, persist, invalidate, clearError]);
}

export type VoicePrivacyConsent = ReturnType<typeof useVoicePrivacyConsent>;

export function VoicePrivacyNotice({ mode, pending, error, onAccept, onDismiss }: {
  mode: VoiceMode;
  pending: boolean;
  error?: string;
  onAccept: () => void;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  const purpose = useId();
  const version = mode === "production" ? productionVoiceConsentVersion : dsPrivacyFirstVersion;

  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    const opener = document.activeElement;
    panel.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => {
      panel.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog ref={dialog} className="history-dialog voice-privacy-dialog" aria-labelledby={title} aria-describedby={purpose}
      onCancel={event => {
        event.preventDefault();
        if (!pending) onDismiss();
      }} onClick={event => {
        if (pending || event.target !== event.currentTarget) return;
        const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onDismiss();
      }}>
      <h2 id={title}>语音隐私告知</h2>
      {mode === "production" ? <>
        <p id={purpose}>选择转写时，DS 将该段录音发送至 DeepSeek。选择朗读时，DS 将所选回复的正文和音色发送至 DeepSeek。</p>
        <p>DeepSeek 依开放平台隐私政策处理和保留数据，并可能将经安全加密和去标识化的输入与输出用于训练或改进。保留期限及相关权利详见下方隐私政策。</p>
        <p>本语音试用独立限额。DS 保存账户的同意版本及时间，你可在设置撤回以停止后续语音传输。</p>
      </> : <>
        <p id={purpose}>当前使用 DS 隔离合成服务。选择转写会上传录音并返回固定测试文字。选择朗读会发送该条回复的正文并返回测试音频。请使用合成测试资料。</p>
        <p>语音数据在内存中处理。待重试的录音和暂停的朗读音频设有两分钟的内存保留期限。</p>
        <p>正式语音使用 DeepSeek。隔离验收仅使用合成服务。</p>
        <p>同意在此标签页的当前登录会话内有效。你可在设置撤回。</p>
      </>}
      <div className="voice-privacy-policy">
        <a href={dsPrivacyPath + "/" + version} target="_blank" rel="noopener">隐私政策</a>
        <span>版本 {version}</span>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      <div className="history-dialog-actions">
        <button ref={cancel} type="button" className="control-button" disabled={pending} onClick={onDismiss}>取消</button>
        <button type="button" className="control-button" data-variant="primary" disabled={pending} onClick={onAccept}>
          {pending ? "正在确认…" : "同意并启用"}
        </button>
      </div>
    </dialog>
  );
}
