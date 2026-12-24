import { videoSourceFormat, type ChatVideoSourceFormat } from "../contracts/ds-video";
import { identifyChatFileName } from "./formats";
import { chatUploadAvailable } from "./source";
import { unifiedAttachmentsEnabled, type UnifiedAttachmentEnvironment } from "./unified-results";
import type { EligibilityActor } from "../ds-eligibility/store";

export interface VideoUploadEnvironment extends UnifiedAttachmentEnvironment {
  DS_UNIFIED_VIDEO_ENABLED?: string;
}

export function videoCaptureAvailable(env: VideoUploadEnvironment, actor?: EligibilityActor) {
  return env.DS_UNIFIED_VIDEO_ENABLED === "true" && unifiedAttachmentsEnabled(env, actor) && chatUploadAvailable(env);
}

export function stagedVideoName(filename: string): { name: string; videoFormat: ChatVideoSourceFormat } | undefined {
  const videoFormat = videoSourceFormat(filename.trim());
  if (!videoFormat) return undefined;
  // Reuse the existing filename checks. Stored video packages carry sampled
  // JPEG evidence, so their temporary storage slot keeps the legacy image shape.
  const validated = identifyChatFileName(filename.trim().slice(0, -videoFormat.length) + "jpg");
  const name = validated.name.slice(0, -3) + videoFormat;
  if (name.length > 120) return undefined;
  return { name, videoFormat };
}
