import type { IntelligentMemoryLayer } from "../contracts/ds-intelligent-memory";

export async function hasIntelligentMemoryTimeline(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_intelligent_memory_facts'").first());
}

// Caller-supplied layer is a fixed memory contract value. "m" is the canonical memory row.
export function currentMemoryValidity(layer: IntelligentMemoryLayer) {
  return " AND NOT EXISTS(SELECT 1 FROM ds_intelligent_memory_facts validity WHERE validity.layer='" + layer
    + "' AND validity.memory_id=m.id AND validity.user_id=m.user_id AND validity.revision=m.revision AND ("
    + "julianday(validity.valid_from)>julianday('now') OR julianday(validity.valid_until)<=julianday('now')))";
}
