import { base64Url, isOpaqueToken } from "../auth/tokens";
import type { ModelProvider } from "../contracts/ds-models";
import type { WalletTestEnvironment } from "../ds-wallet/test-account";

export interface CredentialEnvironment extends WalletTestEnvironment {
  DS_MODEL_KEYS?: string;
  DS_OPENAI_GENERATION_ENABLED?: string;
}

export interface EncryptedCredential {
  ciphertext: string;
  nonce: string;
  keyVersion: number;
}

export class CredentialError extends Error {
  constructor() {
    super("MODEL_ENCRYPTION_UNAVAILABLE");
  }
}

const encoder = new TextEncoder();

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(padded), letter => letter.charCodeAt(0));
  if (base64Url(bytes) !== value) throw new CredentialError();
  return bytes;
}

export async function modelMasterEncryptionKey(env: CredentialEnvironment, version?: number) {
  try {
    const config: unknown = JSON.parse(env.DS_MODEL_KEYS ?? "");
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new CredentialError();
    const { current, keys } = config as Record<string, unknown>;
    const keyVersion = version ?? current;
    if (typeof keyVersion !== "number" || !Number.isSafeInteger(keyVersion) || keyVersion < 1
      || !keys || typeof keys !== "object" || Array.isArray(keys)) throw new CredentialError();
    const value = (keys as Record<string, unknown>)[String(keyVersion)];
    if (!isOpaqueToken(value)) throw new CredentialError();
    const key = await crypto.subtle.importKey("raw", fromBase64Url(value), "AES-GCM", false, ["encrypt", "decrypt"]);
    return { keyVersion, key };
  } catch {
    throw new CredentialError();
  }
}

function scope(provider: ModelProvider, keyVersion: number) {
  return encoder.encode(JSON.stringify(["ds-provider-credential-v1", provider, keyVersion]));
}

export async function encryptCredential(env: CredentialEnvironment, provider: ModelProvider, apiKey: string): Promise<EncryptedCredential> {
  const { key, keyVersion } = await modelMasterEncryptionKey(env);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const result = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: scope(provider, keyVersion) },
    key,
    encoder.encode(apiKey),
  );
  return { ciphertext: base64Url(new Uint8Array(result)), nonce: base64Url(nonce), keyVersion };
}

export async function decryptCredential(
  env: CredentialEnvironment, provider: ModelProvider, value: EncryptedCredential,
): Promise<string> {
  try {
    const { key } = await modelMasterEncryptionKey(env, value.keyVersion);
    const result = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(value.nonce), additionalData: scope(provider, value.keyVersion) },
      key,
      fromBase64Url(value.ciphertext),
    );
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(result);
  } catch {
    throw new CredentialError();
  }
}
