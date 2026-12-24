import { voiceCharacterUnits } from "../contracts/ds-voice";

export class VoiceError extends Error {
  constructor(readonly code: string, readonly status: number, readonly retryAfter?: number) {
    super(code);
  }
}

export function mediaType(message: Request | Response) {
  return message.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
}

export async function readVoiceBody(message: Request | Response, capacity: number, limit: VoiceError, signal: AbortSignal) {
  if (Number(message.headers.get("Content-Length")) > capacity) {
    if (message instanceof Response) await message.body?.cancel().catch(() => undefined);
    throw limit;
  }
  if (!message.body) return new Uint8Array(0);
  const reader = message.body.getReader();
  const declared = Number(message.headers.get("Content-Length"));
  let bytes = new Uint8Array(Number.isSafeInteger(declared) && declared > 0 ? declared : Math.min(4096, capacity));
  let total = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const next = total + value.byteLength;
      if (next > capacity) throw limit;
      if (next > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(capacity, Math.max(next, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, total));
        bytes = grown;
      }
      bytes.set(value, total);
      total = next;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  return bytes.subarray(0, total);
}

export function countVoiceCharacters(text: string, maximum: number, billed = false) {
  let count = 0;
  for (const character of text) {
    const scalar = character.codePointAt(0)!;
    if (scalar >= 0xd800 && scalar <= 0xdfff) return -1;
    count += billed ? voiceCharacterUnits(character) : 1;
    if (count > maximum) break;
  }
  return count;
}
