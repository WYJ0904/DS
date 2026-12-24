import { base64Url } from "../auth/tokens";

export interface ChatFileSource {
  bytes: number;
  stream(): ReadableStream<Uint8Array>;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export async function hashChatFileSource(source: ChatFileSource, signal: AbortSignal) {
  const digest = new crypto.DigestStream("SHA-256");
  await source.stream().pipeTo(digest, { signal });
  return base64Url(new Uint8Array(await digest.digest));
}

export interface ChatUploadEnvironment {
  DS_CHAT_LARGE_FILES_ENABLED?: string;
  DS_CHAT_FILE_STAGING?: R2Bucket;
  DS_CHAT_FILE_STAGING_KEY?: string;
}

export function chatUploadAvailable(env: ChatUploadEnvironment) {
  return env.DS_CHAT_LARGE_FILES_ENABLED === "true" && Boolean(env.DS_CHAT_FILE_STAGING)
    && /^[A-Za-z0-9_-]{43}$/u.test(env.DS_CHAT_FILE_STAGING_KEY ?? "");
}
