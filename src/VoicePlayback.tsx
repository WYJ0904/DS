import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { voiceCharacterUnits, voiceLimits, voiceOptions, voiceTextUnits, type VoiceCapability, type VoiceChoice } from "../server/contracts/ds-voice";
import { playableVoiceWav } from "../server/ds-voice/playable-wav";
import { HistoryError, historyFetch } from "./chat-history-api";
import { isSessionIssue, type SessionIssue } from "./chat-session";
import { IconPlayMediaOutline16 } from "./icons";
import { IconButton } from "./deepseek-ui/IconButton";
import { ReadingBars } from "./deepseek-ui/ReadingBars";
import { synthesizeProductionVoice, voiceQuoteError } from "./voice-http";
import type { OperationQuoteReview } from "./operation-quote";
import "./voice-playback.css";

type PlaybackPhase = "idle" | "loading" | "ready" | "playing" | "paused" | "ended" | "failed";
type PlaybackState = { id: string; phase: PlaybackPhase; notice?: string };

interface PlaybackRequest {
  id: string;
  text: string;
  voice: VoiceChoice;
  audio: HTMLAudioElement;
  segments: string[];
  part: number;
  controller: AbortController;
  url?: string;
}

const speeds = [0.75, 1, 1.25, 1.5, 2];
const idleRetentionMs = 120_000;
function speechSegments(text: string) {
  const segments: string[] = [];
  const encoder = new TextEncoder();
  const bytesLimit = voiceLimits.maxTextRequestBytes - 128;
  let limit = Math.min(voiceLimits.maxTextCharacters, 1_200);
  let start = 0;
  let index = 0;
  let units = 0;
  let bytes = 0;
  let naturalBreak = 0;
  let breakUnits = 0;
  let breakBytes = 0;
  for (const character of text) {
    const width = voiceCharacterUnits(character);
    const jsonBytes = encoder.encode(JSON.stringify(character)).length - 2;
    if (units + width > limit || bytes + jsonBytes > bytesLimit) {
      const splitAtSentence = naturalBreak > start + (index - start) / 2;
      const end = splitAtSentence ? naturalBreak : index;
      const piece = text.slice(start, end).trim();
      if (piece) segments.push(piece);
      start = end;
      units = splitAtSentence ? units - breakUnits : 0;
      bytes = splitAtSentence ? bytes - breakBytes : 0;
      limit = voiceLimits.maxTextCharacters;
    }
    index += character.length;
    units += width;
    bytes += jsonBytes;
    if (/[。！？.!?；;\n]/u.test(character)) {
      naturalBreak = index;
      breakUnits = units;
      breakBytes = bytes;
    }
  }
  const remainder = text.slice(start).trim();
  if (remainder) segments.push(remainder);
  return segments;
}

async function readAudio(response: Response, signal: AbortSignal) {
  if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "audio/wav" || !response.body) {
    await response.body?.cancel();
    throw new Error("Unexpected audio response");
  }
  const bytes = await playableVoiceWav(response.body, signal);
  return new Blob([bytes], { type: "audio/wav" });
}

function playbackError(error: unknown, walletCharge?: boolean) {
  if (error instanceof HistoryError) {
    const quoteNotice = voiceQuoteError(error.message, walletCharge);
    if (quoteNotice) return quoteNotice;
    if (error.message === "VOICE_TEXT_LIMIT") return "本段朗读文字超出服务容量。";
    if (error.message === "VOICE_RATE_LIMIT") return "朗读服务暂忙，请稍后重试。";
    if (error.message === "FREE_MONTHLY_LIMIT") return "本月免费额度已用完。";
    if (error.message === "VOICE_DUPLICATE_REQUEST") return "这次朗读已提交。";
    if (error.message === "ELIGIBILITY_REQUIRED") return "当前账户暂不可使用语音。";
    if (error.message === "VOICE_DISABLED") return "当前会话的朗读服务未开启。";
  }
  if (error instanceof DOMException && error.name === "TimeoutError") return "朗读请求超时，请重试。";
  return "暂时无法朗读，请检查网络或重试。";
}

function usePlayback(
  context: string | undefined, scope: string, mode: VoiceCapability["mode"] | undefined, consented: boolean,
  onConsentRequired: () => void, onSessionIssue: (context: string, issue: SessionIssue) => void, quoteReview: OperationQuoteReview,
  walletCharge?: boolean,
) {
  const audio = useRef<HTMLAudioElement>(null);
  const active = useRef<PlaybackRequest>();
  const [state, setState] = useState<PlaybackState>();
  const [voice, setVoice] = useState<VoiceChoice>(voiceOptions[0]);
  const [speed, setSpeed] = useState(1);
  const speedRef = useRef(speed);

  const release = useCallback(() => {
    const request = active.current;
    active.current = undefined;
    if (!request) return;
    request.controller.abort();
    if (request.url) {
      request.audio.pause();
      request.audio.removeAttribute("src");
      request.audio.load();
      URL.revokeObjectURL(request.url);
    }
  }, []);

  const stop = useCallback((id?: string) => {
    if (id && active.current?.id !== id) return;
    release();
    setState(undefined);
  }, [release]);

  useLayoutEffect(() => {
    setState(undefined);
    return release;
  }, [context, scope, mode, consented, walletCharge, release]);

  useEffect(() => {
    const disconnect = () => stop();
    window.addEventListener("pagehide", disconnect);
    return () => window.removeEventListener("pagehide", disconnect);
  }, [stop]);

  useEffect(() => {
    if (state?.phase !== "ready" && state?.phase !== "paused" && state?.phase !== "ended") return;
    const timer = window.setTimeout(() => stop(state.id), idleRetentionMs);
    return () => window.clearTimeout(timer);
  }, [state?.id, state?.phase, stop]);

  const fail = useCallback((request: PlaybackRequest, notice: string) => {
    if (active.current !== request) return;
    release();
    setState({ id: request.id, phase: "failed", notice });
  }, [release]);

  const play = useCallback(async (request: PlaybackRequest) => {
    try {
      await request.audio.play();
      if (active.current === request && !request.audio.paused) setState({ id: request.id, phase: "playing" });
    } catch (error) {
      if (active.current !== request) return;
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setState({ id: request.id, phase: "ready", notice: "音频已就绪，请点按播放。" });
      } else if (!(error instanceof DOMException && error.name === "AbortError" && request.audio.paused)) {
        fail(request, "浏览器无法播放这段音频，请重试。");
      }
    }
  }, [fail]);

  const loadPart = useCallback(async (request: PlaybackRequest, part: number) => {
    if (!context || !mode || active.current !== request) return;
    request.part = part;
    setState({ id: request.id, phase: "loading" });
    try {
      const body = JSON.stringify({ text: request.segments[part], voice: request.voice });
      const response = mode === "production" ? await synthesizeProductionVoice(context, body, request.controller.signal,
        voiceTextUnits(request.segments[part]), walletCharge, quoteReview)
        : await historyFetch(context, "/api/voice/synthesize", { method: "POST", body, signal: request.controller.signal });
      const blob = await readAudio(response, request.controller.signal);
      if (active.current !== request) return;
      if (request.url) URL.revokeObjectURL(request.url);
      request.url = URL.createObjectURL(blob);
      request.audio.src = request.url;
      request.audio.defaultPlaybackRate = speedRef.current;
      request.audio.playbackRate = speedRef.current;
      await play(request);
    } catch (error) {
      if (active.current !== request) return;
      if (mode === "production" && error instanceof HistoryError && error.message === "VOICE_CONSENT_REQUIRED") {
        stop(request.id);
        onConsentRequired();
        return;
      }
      if (error instanceof HistoryError && isSessionIssue(error.message)) onSessionIssue(context, error.message);
      fail(request, playbackError(error, walletCharge));
    }
  }, [context, mode, fail, onConsentRequired, onSessionIssue, play, quoteReview, walletCharge, stop]);

  const onEnded = useCallback(() => {
    const request = active.current;
    if (!request?.audio.ended) return;
    if (request.part + 1 < request.segments.length) void loadPart(request, request.part + 1);
    else setState({ id: request.id, phase: "ended" });
  }, [loadPart]);

  const toggle = useCallback(async (id: string, rawText: string) => {
    if (!context || !mode) return;
    const text = rawText.trim();
    if (!text) return;
    if (!consented) {
      onConsentRequired();
      return;
    }
    const element = audio.current;
    if (!element) return;
    const current = active.current;
    if (current?.id === id && current.text === text && current.voice === voice) {
      if (!current.url) stop(id);
      else if (!current.audio.paused) {
        current.audio.pause();
        setState({ id, phase: "paused" });
      } else if (current.audio.ended && current.part > 0) await loadPart(current, 0);
      else await play(current);
      return;
    }

    release();
    const segments = speechSegments(text);
    if (!segments.length) return;
    const request: PlaybackRequest = { id, text, voice, audio: element, controller: new AbortController(), segments, part: 0 };
    active.current = request;
    await loadPart(request, 0);
  }, [context, mode, consented, onConsentRequired, loadPart, play, release, stop, voice]);

  const chooseVoice = useCallback((id: string, value: VoiceChoice) => {
    release();
    setVoice(value);
    setState({ id, phase: "idle" });
  }, [release]);

  const chooseSpeed = useCallback((value: number) => {
    speedRef.current = value;
    setSpeed(value);
    const element = audio.current;
    if (!element) return;
    element.defaultPlaybackRate = value;
    if (active.current?.url) element.playbackRate = value;
  }, []);

  const player = useMemo(() => context ? { state, speed, voice, toggle, stop, chooseVoice, chooseSpeed } : undefined,
    [context, state, speed, voice, toggle, stop, chooseVoice, chooseSpeed]);

  return { player, audio, active, setState, fail, onEnded };
}

const VoicePlaybackContext = createContext<ReturnType<typeof usePlayback>["player"]>(undefined);

export function VoicePlaybackScope({ children, context, scope, mode, quoteReview, walletCharge, consented, onConsentRequired, onSessionIssue }: {
  children: ReactNode;
  quoteReview: OperationQuoteReview;
  walletCharge?: boolean;
  context?: string;
  scope: string;
  mode?: VoiceCapability["mode"];
  consented: boolean;
  onConsentRequired: () => void;
  onSessionIssue: (context: string, issue: SessionIssue) => void;
}) {
  const { player, audio, active, setState, fail, onEnded } = usePlayback(context, scope, mode, consented, onConsentRequired, onSessionIssue,
    quoteReview, walletCharge);
  return (
    <VoicePlaybackContext.Provider value={player}>
      {children}
      {player && consented ? <audio hidden ref={audio} preload="none" onEnded={onEnded} onPause={() => {
        const request = active.current;
        if (request?.audio.paused && !request.audio.ended) {
          setState((previous) => previous?.id === request.id && previous.phase === "playing"
            ? { id: request.id, phase: "paused" } : previous);
        }
      }} onError={() => {
        const request = active.current;
        if (request?.url && request.audio.error) fail(request, "浏览器无法播放这段音频，请重试。");
      }} /> : null}
    </VoicePlaybackContext.Provider>
  );
}

export function VoiceReplyAction({ id, text }: { id: string; text: string }) {
  const player = useContext(VoicePlaybackContext);
  const stop = player?.stop;
  useLayoutEffect(() => () => stop?.(id), [id, stop, text]);
  if (!player || !text.trim()) return null;
  const current = player.state?.id === id ? player.state : undefined;
  const phase = current?.phase ?? "idle";
  const label = phase === "loading" ? "取消朗读" : phase === "playing" ? "暂停朗读" : phase === "paused" ? "继续朗读"
    : phase === "ready" ? "播放朗读" : phase === "ended" ? "再次朗读" : phase === "failed" ? "重试朗读" : "朗读回复";
  return (
    <div className="voice-reply-actions" data-state={phase}>
      <IconButton className="msg-icon-action" tooltip={label} tooltipPlacement="bottom"
        icon={phase === "loading" || phase === "playing" ? <ReadingBars mode={phase} /> : <IconPlayMediaOutline16 />}
        onClick={() => phase === "loading" ? player.stop(id) : void player.toggle(id, text)} />
      {current ? <>
        {phase !== "idle" && phase !== "loading" && phase !== "failed" ?
          <button type="button" className="msg-action-btn msg-icon-action" aria-label="停止朗读" title="停止朗读"
            onClick={() => player.stop(id)}><span className="voice-reply-stop" aria-hidden="true" /></button> : null}
        <select className="voice-reply-select" aria-label="朗读音色" value={player.voice}
          onChange={(event) => player.chooseVoice(id, event.target.value as VoiceChoice)}>
          {voiceOptions.map((name) => <option key={name} value={name}>{name === "stella" ? "Stella" : "Tide"}</option>)}
        </select>
        <select className="voice-reply-select" aria-label="朗读语速" value={player.speed}
          onChange={(event) => player.chooseSpeed(Number(event.target.value))}>
          {speeds.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
        </select>
        {phase === "loading" ? <span className="msg-action-status" role="status">正在准备音频…</span> : null}
        {current.notice ? <span className="msg-action-status" role={phase === "failed" ? "alert" : "status"}>{current.notice}</span> : null}
      </> : null}
    </div>
  );
}
