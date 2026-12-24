/* The microphone icon is adapted from DeepSeek Chat Demo (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { voiceLimits, type VoiceCapability } from "../server/contracts/ds-voice";
import { credentialHeaders, HistoryError } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { canRecordVoice, pcmVoiceWaves, recordVoice, releaseMicrophone, type VoiceCapture } from "./voice-capture";
import { pricedVoiceHeaders, voiceQuoteError } from "./voice-http";
import type { OperationQuoteReview } from "./operation-quote";
import { VoiceButton } from "./deepseek-ui/VoiceButton";
import { Spectrum } from "./deepseek-ui/Spectrum";
import { usePrefersReducedMotion } from "./deepseek-ui/ReadingBars";
import { useIsMobile } from "./deepseek-ui/viewport";
import "./voice-input.css";

type Phase = "idle" | "permission" | "recording" | "preparing" | "ready" | "transcribing" | "retry";
type Status = { phase: Phase; notice?: string };

interface VoiceOperation {
  controller: AbortController;
  capture?: VoiceCapture;
  audio?: Blob[];
  next: number;
  transcript: string[];
  expiry?: number;
  uploading?: boolean;
}

const retention = 120_000;
const notices: Record<string, string> = {
  VOICE_DISABLED: "当前账户或预览环境暂未开放语音输入。",
  VOICE_INVALID_AUDIO: "这段音频无法转写，请重新录音。",
  VOICE_AUDIO_LIMIT: "录音超出大小上限，请缩短后再试。",
  VOICE_RATE_LIMIT: "语音请求过于频繁，请稍后重试。",
  FREE_MONTHLY_LIMIT: "本月免费额度已用完。",
  VOICE_DUPLICATE_REQUEST: "这次录音已提交。",
  ELIGIBILITY_REQUIRED: "当前账户暂不可使用语音。",
  VOICE_UNAVAILABLE: "暂时无法转写，可重试这段录音。",
};

function microphoneError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return "未获得麦克风权限。请在浏览器中允许后重试。";
    if (error.name === "NotFoundError") return "未检测到可用麦克风。";
    if (error.name === "NotReadableError") return "无法读取麦克风，请检查设备是否被其他应用占用。";
  }
  return "无法开始录音，请检查麦克风或改为输入文字。";
}

export function VoiceInput({ context, mode, disabled, quoteReview, walletCharge, consented, onConsentRequired, onTranscript, onBusyChange, onSessionIssue, spectrumHost }: {
  context: string;
  mode: VoiceCapability["mode"];
  disabled: boolean;
  quoteReview: OperationQuoteReview;
  walletCharge?: boolean;
  consented: boolean;
  onConsentRequired: () => void;
  onTranscript: (text: string) => void;
  onBusyChange: (busy: boolean) => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
  spectrumHost: RefObject<HTMLFormElement>;
}) {
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const [seconds, setSeconds] = useState(0);
  const operation = useRef<VoiceOperation>();
  const trigger = useRef<HTMLButtonElement>(null);
  const noticeId = useId();
  const { phase, notice } = status;
  const recording = phase === "recording";
  const idle = phase === "idle";
  const supported = canRecordVoice();
  const mobile = useIsMobile();
  const reducedMotion = usePrefersReducedMotion();
  const spectrumTarget = recording && mobile && !reducedMotion ? spectrumHost.current : null;
  const getAnalyser = useCallback(() => operation.current?.capture?.getAnalyser() ?? null, []);

  const release = useCallback(() => {
    const active = operation.current;
    if (!active) return;
    operation.current = undefined;
    active.controller.abort();
    active.capture?.cancel();
    active.audio = undefined;
    window.clearTimeout(active.expiry);
    onBusyChange(false);
  }, [onBusyChange]);

  const discard = useCallback((notice?: string) => {
    release();
    setStatus({ phase: "idle", notice });
  }, [release]);

  useLayoutEffect(() => {
    const hide = () => {
      if (operation.current) discard("录音已取消。");
    };
    const visibility = () => { if (document.hidden) hide(); };
    function focusDialog(event: FocusEvent) {
      if (!operation.current || !(event.target instanceof Element)) return;
      const dialog = event.target.closest("dialog[open]");
      if (dialog && !dialog.contains(trigger.current)) hide();
    }
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("focusin", focusDialog);
    return () => {
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("focusin", focusDialog);
      release();
    };
  }, [discard, release]);

  useLayoutEffect(() => {
    if (disabled || !consented) discard();
  }, [disabled, consented, discard]);

  useEffect(() => {
    if (!recording) return;
    const since = performance.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - since) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [recording]);

  async function transcribe(active: VoiceOperation) {
    if (!consented || operation.current !== active || !active.audio?.length || active.uploading) return;
    window.clearTimeout(active.expiry);
    active.uploading = true;
    setStatus({ phase: "transcribing" });
    const audio = active.audio;
    const complete = (notice?: string) => {
      const recognized = active.transcript.join(" ").trim();
      discard(notice ?? (recognized ? "转写已填入草稿。" : "没有识别到文字，请重新录音。"));
      if (recognized) onTranscript(recognized);
    };
    try {
      for (; active.next < audio.length; active.next++) {
        // pcmVoiceWaves emits mono 16-bit PCM with a fixed 44-byte WAV header.
        const seconds = Math.ceil((audio[active.next].size - 44) / (2 * voiceLimits.sampleRate));
        const headers = await pricedVoiceHeaders(mode, quoteReview, context, "voice_asr", seconds, active.controller.signal, walletCharge);
        const response = await fetch("/api/voice/transcribe", {
          method: "POST", body: audio[active.next],
          headers: { ...credentialHeaders(context), ...headers, "Content-Type": "audio/wav" },
          signal: active.controller.signal, cache: "no-store", redirect: "error",
        });
        const result = await response.json().catch(() => ({})) as { error?: string; text?: unknown };
        if (operation.current !== active) return;
        if (!response.ok) {
          const code = typeof result.error === "string" ? result.error : "";
          if (isSessionIssue(code)) {
            discard();
            onSessionIssue(context, code);
            return;
          }
          if (mode === "production" && code === "VOICE_CONSENT_REQUIRED") {
            discard();
            onConsentRequired();
            return;
          }
          const quoteNotice = (quoteReview.preview || walletCharge) && voiceQuoteError(code, walletCharge);
          if (quoteNotice) {
            setStatus({ phase: "ready", notice: quoteNotice });
            return;
          }
          if (mode === "synthetic" && (response.status === 429 || response.status === 408 || response.status >= 500)) {
            setStatus({ phase: "retry", notice: notices[code] ?? notices.VOICE_UNAVAILABLE });
          } else {
            const message = code === "VOICE_UNAVAILABLE" ? "本次转写未完成，请重新录音。" : notices[code] ?? "转写未完成。";
            complete(active.transcript.length ? "部分录音未完成转写。" : message);
          }
          return;
        }
        const text = typeof result.text === "string" ? result.text.trim() : "";
        if (text) active.transcript.push(text);
      }
      complete();
    } catch (error) {
      if (operation.current !== active) return;
      if (error instanceof HistoryError && (quoteReview.preview || walletCharge)) {
        if (isSessionIssue(error.message)) { discard(); onSessionIssue(context, error.message); }
        else setStatus({ phase: "ready", notice: voiceQuoteError(error.message, walletCharge)
          ?? voiceQuoteError("PRICE_QUOTE_UNAVAILABLE", walletCharge) });
      } else if (mode === "synthetic") setStatus({ phase: "retry", notice: "连接中断，可重试剩余录音。" });
      else complete(active.transcript.length ? "连接中断，已填入完成的转写。" : "连接中断，请重新录音。");
    } finally {
      active.uploading = false;
      if (operation.current === active) active.expiry = window.setTimeout(() => discard("本地录音已清除，请重新录音。"), retention);
    }
  }

  async function prepare(active: VoiceOperation, audio: Blob) {
    if (operation.current !== active) return;
    active.capture = undefined;
    setStatus({ phase: "preparing" });
    try {
      const waves = await pcmVoiceWaves(audio, active.controller.signal);
      if (operation.current !== active) return;
      active.audio = waves;
      void transcribe(active);
    } catch {
      if (operation.current === active) discard("浏览器无法转换这段录音。请重新录音或改为输入文字。");
    }
  }

  async function start() {
    if (operation.current || disabled) return;
    if (!consented) {
      onConsentRequired();
      return;
    }
    if (!supported) {
      setStatus({ phase: "idle", notice: window.isSecureContext
        ? "此浏览器暂不支持录音转写，请输入文字。"
        : "语音输入需要安全的 HTTPS 页面。" });
      return;
    }
    const active: VoiceOperation = { controller: new AbortController(), next: 0, transcript: [] };
    operation.current = active;
    onBusyChange(true);
    setStatus({ phase: "permission" });
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (operation.current !== active) {
        releaseMicrophone(stream);
        return;
      }
      active.capture = recordVoice(stream, audio => { void prepare(active, audio); },
        () => discard("录音中断，请检查麦克风后重试。"));
      setSeconds(0);
      setStatus({ phase: "recording" });
    } catch (error) {
      if (stream) releaseMicrophone(stream);
      if (operation.current === active) discard(microphoneError(error));
    }
  }

  function cancel() {
    discard();
    trigger.current?.focus({ preventScroll: true });
  }

  const label = recording ? "停止录音" : "语音输入";
  const info = notice ?? {
    idle: "",
    permission: "等待麦克风授权…",
    recording: "正在录音，停止后转写。",
    preparing: "正在处理录音…",
    ready: "",
    transcribing: "正在转写…",
    retry: "",
  }[phase];
  return <div className="voice-input" onKeyDown={event => {
    if (event.key === "Escape" && (!idle || notice)) {
      event.stopPropagation();
      cancel();
    }
  }}>
    <VoiceButton ref={trigger} label={label} descriptionId={info ? noticeId : undefined}
      recording={recording} transcribing={phase === "transcribing"}
      disabled={disabled || (!idle && !recording)} seconds={seconds}
      onClick={() => {
        if (disabled) return;
        if (recording) {
          setStatus({ phase: "preparing" });
          operation.current?.capture?.stop();
        } else if (idle) void start();
      }} />
    {spectrumTarget ? createPortal(<Spectrum getAnalyser={getAnalyser} />, spectrumTarget) : null}
    {info && <div className="voice-input-panel">
      <p id={noticeId} role="status" key={phase} data-motion-pending={phase === "transcribing" || undefined}>{info}</p>
      {(phase === "ready" || phase === "retry") &&
        <button type="button" className="msg-action-btn" onClick={() => {
          if (operation.current) void transcribe(operation.current);
        }}>{phase === "retry" ? "重试转写" : "转写录音"}</button>}
      <button type="button" className="msg-action-btn" onClick={cancel}>{idle ? "关闭语音提示" : "取消录音"}</button>
    </div>}
  </div>;
}
