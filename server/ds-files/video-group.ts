import { requestedVideoRanges, videoRangeIntersects } from "../contracts/ds-video";
import { GenerationError } from "../ds-chat/providers";
import type { EligibilityActor } from "../ds-eligibility/store";
import { readStagedVideoEvidence, type StoredVideoEvidence } from "../ds-tools/video-evidence";
import type { ChatFileSource, ChatUploadEnvironment } from "./source";
import { openRetainedImage } from "./staging";

export async function hasVideoEvidenceBatches(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_video_evidence_batches'").first());
}

export async function videoAttachmentIsComplete(db: D1Database, actor: EligibilityActor, conversationId: string, attachmentId: string) {
  if (!await hasVideoEvidenceBatches(db)) return true;
  const part = await db.prepare(`SELECT v.ordinal,v.batch_count AS batchCount,(
      SELECT count(*) FROM ds_video_evidence_batches pieces JOIN chat_history_files f ON f.id=pieces.attachment_id
      WHERE pieces.group_id=v.group_id AND f.user_id=?2 AND f.conversation_id=?3
        AND f.state='ready' AND f.expires_at>unixepoch()
    ) AS ready FROM ds_video_evidence_batches v JOIN chat_history_files f ON f.id=v.attachment_id
    WHERE v.attachment_id=?1 AND f.user_id=?2 AND f.conversation_id=?3`)
    .bind(attachmentId, actor.userId, conversationId).first<{ ordinal: number; batchCount: number; ready: number }>();
  return !part || part.ordinal === 0 && part.batchCount === part.ready;
}

export async function readConversationVideo(db: D1Database, actor: EligibilityActor, env: ChatUploadEnvironment,
  conversationId: string, attachmentId: string, primary: ChatFileSource, question: string, signal: AbortSignal,
  progress?: () => void): Promise<StoredVideoEvidence> {
  const first = await readStagedVideoEvidence(primary, signal);
  if (!first.batch) return first;
  const unavailable = () => new GenerationError("FILE_UNAVAILABLE", 409);
  const batch = first.batch;
  if (batch.groupId !== attachmentId || batch.ordinal !== 0) throw unavailable();
  const { results } = await db.prepare(`SELECT v.attachment_id AS id,v.ordinal,v.start_ms AS startMs,v.end_ms AS endMs
    FROM ds_video_evidence_batches v JOIN chat_history_files f ON f.id=v.attachment_id
    WHERE v.group_id=?1 AND f.user_id=?2 AND f.conversation_id=?3 AND f.state='ready' AND f.expires_at>unixepoch()
    ORDER BY v.ordinal`).bind(attachmentId, actor.userId, conversationId).all<{
      id: string; ordinal: number; startMs: number; endMs: number;
    }>();
  if (results.length !== batch.count) throw unavailable();
  const requested = requestedVideoRanges(question, first.durationMs);
  const pieces: StoredVideoEvidence[] = [];
  for (const part of results) {
    signal.throwIfAborted();
    if (requested.length && !requested.some(range => videoRangeIntersects(range, part))) continue;
    const evidence = part.ordinal === 0 ? first : await readStagedVideoEvidence(
      await openRetainedImage(db, actor, env, conversationId, part.id), signal);
    if (evidence.batch?.groupId !== attachmentId || evidence.batch.ordinal !== part.ordinal) throw unavailable();
    pieces.push(evidence);
    progress?.();
  }
  return {
    version: 3, durationMs: first.durationMs, partial: pieces.some(piece => piece.partial),
    frames: pieces.flatMap(piece => piece.frames),
    audioStatus: pieces.some(piece => piece.audioStatus === "included") ? "included"
      : pieces.some(piece => piece.audioStatus === "unsupported") ? "unsupported" : "absent",
    audio: pieces.flatMap(piece => piece.audio), captions: pieces.flatMap(piece => piece.captions),
  };
}
