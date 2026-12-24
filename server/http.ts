export const apiHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function apiJson(body: unknown, status = 200, headers: HeadersInit = apiHeaders): Response {
  return Response.json(body, { status, headers });
}

export function methodNotAllowed(allow: string): Response {
  return apiJson({ error: "METHOD_NOT_ALLOWED" }, 405, { ...apiHeaders, Allow: allow });
}

export function sameOriginMutation(request: Request, url: URL): boolean {
  return request.headers.get("Origin") === url.origin && request.headers.get("X-DS-CSRF") === "1";
}

export async function bodyIsEmpty(request: Request): Promise<boolean> {
  const length = request.headers.get("Content-Length");
  if (length !== null) return length === "0";
  if (!request.body) return true;
  const reader = request.body.getReader();
  try {
    const { done } = await reader.read();
    if (!done) await reader.cancel();
    return done;
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

export async function readJsonObject(message: Request | Response, capacity: number): Promise<Record<string, unknown>> {
  const mime = message.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mime !== "application/json" || !message.body || Number(message.headers.get("Content-Length")) > capacity) {
    await message.body?.cancel();
    throw new Error("Invalid JSON envelope");
  }
  const reader = message.body.getReader();
  let buffer = new Uint8Array(Math.min(capacity, 4096));
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.byteLength > capacity) {
        await reader.cancel();
        throw new Error("Oversized JSON envelope");
      }
      if (length + chunk.value.byteLength > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(capacity, Math.max(length + chunk.value.byteLength, buffer.byteLength * 2)));
        grown.set(buffer.subarray(0, length));
        buffer = grown;
      }
      buffer.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buffer.subarray(0, length)));
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid JSON envelope");
  return result as Record<string, unknown>;
}
