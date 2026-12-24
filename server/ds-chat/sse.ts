export async function* readSse(body: ReadableStream<Uint8Array>, signal: AbortSignal, maxFrameLength: number, progress?: () => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  let lineBuffer = "";
  let data: string[] = [];
  let frameLength = 0;
  let ended = false;

  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!ended) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      ended = next.done;
      if (next.value?.length) progress?.();
      // EOF does not complete an SSE frame. A partial terminal must not count as success.
      lineBuffer += next.done ? decoder.decode() : decoder.decode(next.value, { stream: true });
      // Keep a trailing CR until the next chunk so split CRLF stays one newline.
      const boundary = ended ? lineBuffer.length : lineBuffer.length - Number(lineBuffer.endsWith("\r"));
      const lines = lineBuffer.slice(0, boundary).split(/\r\n|\r|\n/);
      lineBuffer = (lines.pop() ?? "") + lineBuffer.slice(boundary);
      if (lineBuffer.length > maxFrameLength) throw new Error("SSE frame too large");
      for (const line of lines) {
        if (!line) {
          if (data.length) yield data.join("\n");
          data = [];
          frameLength = 0;
        } else if (line === "data" || line.startsWith("data:")) {
          const value = line.slice(line.startsWith("data: ") ? 6 : 5);
          frameLength += value.length + 1;
          if (frameLength > maxFrameLength) throw new Error("SSE frame too large");
          data.push(value);
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
