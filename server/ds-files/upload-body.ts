import type { ChatFileSource } from "./source";

// Use the Workers fixed-length body so fetch sends a Content-Length rather
// than a chunked transfer. Neither the framing nor the relay reads the whole file.
export function fixedChatFileBody(source: Pick<ChatFileSource, "bytes" | "stream">, signal: AbortSignal, head = "", tail = "") {
  const prefix = new Blob([head]);
  const suffix = new Blob([tail]);
  const { readable, writable } = new FixedLengthStream(prefix.size + source.bytes + suffix.size);
  const cancellation = new AbortController();
  const pipeSignal = AbortSignal.any([signal, cancellation.signal]);
  const completed = (async () => {
    if (prefix.size) await prefix.stream().pipeTo(writable, { preventClose: true, signal: pipeSignal });
    await source.stream().pipeTo(writable, { preventClose: suffix.size > 0, signal: pipeSignal });
    if (suffix.size) await suffix.stream().pipeTo(writable, { signal: pipeSignal });
  })().then(() => true, () => false);
  return { body: readable, completed, cancel: () => cancellation.abort() };
}
