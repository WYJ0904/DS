import { voiceLimits } from "../server/contracts/ds-voice";

const recordingTypes = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"];

export function canRecordVoice() {
  return window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder === "function" && typeof OfflineAudioContext === "function";
}

export function releaseMicrophone(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

export interface VoiceCapture {
  stop: () => void;
  cancel: () => void;
  getAnalyser: () => AnalyserNode | null;
}

export function recordVoice(stream: MediaStream, onStopped: (audio: Blob) => void, onError: () => void): VoiceCapture {
  const mimeType = recordingTypes.find(type => MediaRecorder.isTypeSupported(type));
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 64_000 } : undefined);
  const parts: Blob[] = [];
  let attemptedAnalyser = false;
  let audioContext: AudioContext | undefined;
  let analyser: AnalyserNode | null = null;

  function closeAnalyser() {
    analyser = null;
    const context = audioContext;
    audioContext = undefined;
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  }

  function getAnalyser() {
    if (attemptedAnalyser || recorder.state !== "recording") return analyser;
    attemptedAnalyser = true;
    try {
      audioContext = new AudioContext();
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 2048;
      audioContext.createMediaStreamSource(stream).connect(analyser);
      if (audioContext.state === "suspended") void audioContext.resume().catch(() => undefined);
    } catch {
      closeAnalyser();
    }
    return analyser;
  }

  function release() {
    recorder.ondataavailable = null;
    recorder.onerror = null;
    recorder.onstop = null;
    if (recorder.state !== "inactive") recorder.stop();
    closeAnalyser();
    releaseMicrophone(stream);
    parts.length = 0;
  }

  recorder.ondataavailable = ({ data }) => {
    if (data.size) parts.push(data);
  };
  recorder.onerror = () => {
    release();
    onError();
  };
  recorder.onstop = () => {
    const audio = new Blob(parts, { type: recorder.mimeType });
    release();
    if (audio.size) onStopped(audio);
    else onError();
  };
  recorder.start(250);
  return { stop: () => { if (recorder.state !== "inactive") recorder.stop(); }, cancel: release, getAnalyser };
}

export async function pcmVoiceWaves(recording: Blob, signal: AbortSignal) {
  const { sampleRate, maxDurationSeconds, maxAudioBytes } = voiceLimits;
  signal.throwIfAborted();
  const decoding = new OfflineAudioContext(1, 1, sampleRate);
  const audio = await decoding.decodeAudioData(await recording.arrayBuffer());
  signal.throwIfAborted();
  if (!audio.length || audio.sampleRate !== sampleRate) throw new Error("VOICE_INVALID_AUDIO");
  const capacity = Math.min(maxDurationSeconds * sampleRate, Math.floor((maxAudioBytes - 44) / 2));
  const waves: Blob[] = [];
  for (let offset = 0; offset < audio.length; offset += capacity) {
    signal.throwIfAborted();
    waves.push(waveFromPcm(audio, offset, Math.min(capacity, audio.length - offset)));
  }
  return waves;
}

function waveFromPcm(audio: AudioBuffer, offset: number, length: number) {
  const { sampleRate } = audio;
  const channels = Array.from({ length: audio.numberOfChannels }, (_, channel) => audio.getChannelData(channel));
  const dataBytes = length * 2;
  const wave = new DataView(new ArrayBuffer(44 + dataBytes));
  wave.setUint32(0, 0x52494646); // RIFF
  wave.setUint32(4, 36 + dataBytes, true);
  wave.setUint32(8, 0x57415645); // WAVE
  wave.setUint32(12, 0x666d7420); // fmt
  wave.setUint32(16, 16, true);
  wave.setUint16(20, 1, true); // PCM
  wave.setUint16(22, 1, true); // Mono
  wave.setUint32(24, sampleRate, true);
  wave.setUint32(28, sampleRate * 2, true);
  wave.setUint16(32, 2, true);
  wave.setUint16(34, 16, true);
  wave.setUint32(36, 0x64617461); // data
  wave.setUint32(40, dataBytes, true);
  for (let index = 0; index < length; index++) {
    let sample = 0;
    for (const channel of channels) sample += channel[offset + index];
    const mono = Math.max(-1, Math.min(1, sample / channels.length));
    wave.setInt16(44 + index * 2, mono * (mono < 0 ? 0x8000 : 0x7fff), true);
  }
  return new Blob([wave], { type: "audio/wav" });
}
