import type { ModelPolicy } from "../contracts/ds-models";

const encoder = new TextEncoder();

export async function modelVisible(
  policy: ModelPolicy & { rolloutKey: string; rolloutAlgorithm: "sha256-uint32-v1" },
  userId: string,
  staff: boolean,
): Promise<boolean> {
  if (staff || policy.mode === "all") return true;
  if (policy.mode !== "percentage" || policy.percent === 0) return false;
  if (policy.percent === 100) return true;
  if (policy.rolloutAlgorithm !== "sha256-uint32-v1") return false;
  const bytes = await crypto.subtle.digest("SHA-256",
    encoder.encode(JSON.stringify(["ds-model-rollout-v1", policy.rolloutKey, userId])));
  // A fixed integer threshold preserves inclusion when the percentage increases.
  return new DataView(bytes).getUint32(0) < Math.floor(2 ** 32 * policy.percent / 100);
}
