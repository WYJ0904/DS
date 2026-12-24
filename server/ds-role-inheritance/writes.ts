import { fingerprintMemoryContent } from "../ds-memory/content-fingerprint";
import { digest } from "../auth/tokens";
import type { InheritanceConfirmation, InheritanceSuggestion } from "../contracts/ds-role-inheritance";
import { roleFieldLimits, type RoleInput } from "../contracts/ds-roles";
import type { EligibilityActor } from "../ds-eligibility/store";
import { HistoryError } from "../ds-history/auth";
import { query } from "../ds-history/store";
import { retrievalActor } from "../ds-history-retrieval/settings";
import { isSensitiveMemoryEvidence } from "../ds-intelligent-memory/evidence";
import { getRole, getRoleVersion, parseRoleFields, retainedRoleLimit, roleLimit, versionLimit } from "../ds-roles/store";
import {
  inheritanceConflict, inheritanceLive, ownRun, readInheritanceRun, reconstructInheritance, requireInheritanceScope,
  type InheritanceRow,
} from "./store";
import { cleanSuggestionText } from "./suggestions";
import { readBatchedChoices } from "./batches";

type Choice = InheritanceSuggestion & { content: string };
type Receipt = Pick<Choice, "kind"> & {
  id?: string;
  field?: keyof RoleInput;
  source: Pick<Choice["source"], "conversationId" | "branchId" | "messageId" | "attemptId">;
};

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const reviewClaim = "j.user_id=?3 AND j.id=?4 AND j.status='review' AND j.confirmation_digest=?5";
const undoClaim = "j.user_id=?3 AND j.id=?4 AND j.status='undone'";
const invalid = () => new HistoryError("INVALID_REQUEST", 400);
const allowance = `(SELECT count(*) FROM ds_roles WHERE user_id=?3)<${retainedRoleLimit}
  AND (SELECT count(*) FROM ds_roles WHERE user_id=?3 AND status<>'deleted')<${roleLimit}`;
function acceptedRows(suggestions: InheritanceSuggestion[], confirmation: InheritanceConfirmation) {
  const fromModel = new Map(suggestions.map(suggestion => [suggestion.id, suggestion]));
  const seen = new Set<string>();
  return confirmation.suggestions.map(choice => {
    const original = fromModel.get(choice.id);
    if (!original || seen.has(choice.id)) throw invalid();
    const limit = original.kind === "roleField" ? roleFieldLimits[original.field] : undefined;
    const content = cleanSuggestionText(choice.content, limit);
    if (!content) throw invalid();
    seen.add(choice.id);
    return { ...original, content };
  });
}

function patchRoleSettings(prior: RoleInput | undefined, choices: Choice[], name: string | undefined) {
  const patch: { -readonly [Key in keyof RoleInput]?: RoleInput[Key] } = {};
  for (const item of choices) {
    if (item.kind !== "roleField") continue;
    const current = prior?.[item.field];
    if (current?.includes(item.content)) continue;
    patch[item.field] = !current || item.field === "name" ? item.content : current + "\n" + item.content;
  }
  if (name !== undefined) {
    if (prior || !cleanSuggestionText(name, roleFieldLimits.name)) throw invalid();
    patch.name = name;
  }
  if (!prior && !patch.name) throw new HistoryError("INHERITANCE_ROLE_NAME_REQUIRED", 400);
  return parseRoleFields(patch, prior);
}

async function settingsRecord(fields: RoleInput) {
  const json = JSON.stringify(fields);
  return { json, hash: await digest(json), search: (fields.name + "\n" + fields.description).toLowerCase() };
}

function acceptedMemoryContent(item: Choice) {
  if (item.nature === "fiction") return "【虚构剧情】" + item.content;
  if (item.nature === "fact") return "【" + item.source.createdAt.slice(0, 10) + " 的自述，现状需确认】" + item.content;
  return item.content;
}

function receiptSource(item: Choice): Receipt["source"] {
  const { conversationId, branchId, messageId, attemptId } = item.source;
  return { conversationId, branchId, messageId, attemptId };
}

async function prepareMemories(db: D1Database, actor: EligibilityActor, row: InheritanceRow, confirmation: string,
  roleId: string, items: Choice[]) {
  const writes: D1PreparedStatement[] = [];
  const receipts: Receipt[] = [];
  for (const item of items) {
    const source = receiptSource(item);
    if (item.kind === "roleField") {
      receipts.push({ kind: item.kind, field: item.field, source });
      continue;
    }
    const id = crypto.randomUUID();
    const content = acceptedMemoryContent(item);
    const [hash, plainHash] = await Promise.all([fingerprintMemoryContent(content), fingerprintMemoryContent(item.content)]);
    const layer = item.kind === "roleMemory" ? "role" : "profile";
    receipts.push({ id, kind: item.kind, source });
    if (layer === "role") {
      const nickname = /称呼|叫我|昵称|\b(?:nickname|call me|go by)\b/iu.test(item.content);
      const category = item.nature === "preference" ? nickname ? "relationship" : "agreement"
        : item.nature === "fiction" ? "background" : "event";
      writes.push(query(db, actor, `INSERT INTO ds_role_memories(id,user_id,role_ref,role_version,content,content_fingerprint,
        category,source_type) SELECT ?6,?3,?7,r.version,?8,?9,?10,'explicit'
        FROM ds_role_inheritance_runs j JOIN ds_roles r ON r.id=?7 AND r.user_id=?3 AND r.status='active'
        WHERE ${reviewClaim} AND NOT EXISTS (SELECT 1 FROM ds_role_memories m WHERE m.user_id=?3 AND m.role_ref=?7
          AND m.deleted_at IS NULL AND m.content_fingerprint IN (?9,?11))`,
      row.id, confirmation, id, roleId, content, hash, category, plainHash));
    } else {
      const category = item.nature === "preference" ? "preference" : "background";
      writes.push(query(db, actor, `INSERT INTO ds_profile_memories(id,user_id,role_ref,content,content_fingerprint,category,
        source_type,confidence,user_confirmed,authorized,sensitive,visibility,revision)
        SELECT ?6,?3,?7,?8,?9,?10,'explicit','user_stated',1,1,?11,'private',1
        FROM ds_role_inheritance_runs j WHERE ${reviewClaim}
          AND NOT EXISTS (SELECT 1 FROM ds_profile_memories m WHERE m.user_id=?3 AND m.deleted_at IS NULL
            AND m.content_fingerprint IN (?9,?12))
          AND NOT EXISTS (SELECT 1 FROM ds_profile_memory_exclusions e WHERE e.user_id=?3 AND e.expires_at>?2
            AND e.content_fingerprint IN (?9,?12))`,
      row.id, confirmation, id, roleId, content, hash, category,
      Number(item.sensitive || isSensitiveMemoryEvidence(item.content)), plainHash));
    }
    // A deliberately confirmed import uses separate provenance. Ordinary auto-extraction still excludes imported history.
    const canonical = layer === "role" ? "ds_role_memories" : "ds_profile_memories";
    writes.push(query(db, actor, `INSERT INTO ds_intelligent_memory_facts(layer,memory_id,user_id,scope_key,status,nature,
      source_conversation_id,source_branch_id,source_message_id,revision,confirmed)
      SELECT ?6,m.id,?3,?7,?8,?9,?10,?11,?12,m.revision,1
      FROM ds_role_inheritance_runs j JOIN ${canonical} m ON m.id=?13 AND m.user_id=?3 WHERE ${reviewClaim}`,
    row.id, confirmation, layer, roleId, item.nature === "fact" ? "historical" : "current",
    item.nature === "fiction" ? "fiction" : "fact", source.conversationId, source.branchId, source.messageId, id));
  }
  return { writes, receipts };
}

export async function confirmInheritance(db: D1Database, actor: EligibilityActor, id: string, body: InheritanceConfirmation) {
  const row = await readInheritanceRun(db, actor, id);
  const confirmation = await digest(JSON.stringify(body));
  if (row.status === "confirmed") {
    if (row.confirmationDigest === confirmation) return row;
    throw inheritanceConflict();
  }
  if (row.status !== "review") throw inheritanceConflict();
  if (!body.suggestions.length && !body.fields) throw new HistoryError("INHERITANCE_CONFIRMATION_REQUIRED", 400);
  const prior = (await requireInheritanceScope(db, actor, row.roleId)) ?? undefined;
  if (prior && prior.revision !== row.targetRevision) throw new HistoryError("INHERITANCE_ROLE_CHANGED", 409);
  if (row.execution === "legacy") await reconstructInheritance(db, actor, row);
  const suggestions = row.execution === "batched" ? await readBatchedChoices(db, actor, id, body.suggestions)
    : JSON.parse(row.suggestions ?? "[]") as InheritanceSuggestion[];
  const choices = acceptedRows(suggestions, body);
  const fields = patchRoleSettings(prior, choices, body.fields?.name);
  const settings = await settingsRecord(fields);
  const changed = !prior || Object.keys(roleFieldLimits).some(key => prior[key as keyof RoleInput] !== fields[key as keyof RoleInput]);
  if (prior && changed && prior.version >= versionLimit - 1) throw new HistoryError("ROLE_VERSION_LIMIT_REACHED", 409);
  const roleId = row.roleId ?? crypto.randomUUID();
  const { writes, receipts } = await prepareMemories(db, actor, row, confirmation, roleId, choices);
  const statements = [query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET confirmation_digest=?5
    WHERE j.id=?4 AND ${ownRun} AND j.status='review' AND ${inheritanceLive}
      AND (j.target_role_id IS NOT NULL OR (${allowance})) RETURNING id`, id, confirmation)];
  if (!prior) {
    const requestId = crypto.randomUUID();
    statements.push(query(db, actor, `INSERT INTO ds_roles(id,user_id,request_id,request_digest,settings_json,settings_digest,search_text)
      SELECT ?6,?3,?7,?8,?9,?10,?11 FROM ds_role_inheritance_runs j WHERE ${reviewClaim}`,
    id, confirmation, roleId, requestId, await digest(JSON.stringify(["inheritance", id])), settings.json, settings.hash, settings.search));
  } else if (changed) {
    statements.push(query(db, actor, `UPDATE ds_roles AS r SET settings_json=?7,settings_digest=?8,search_text=?9,
      revision=revision+1,version=version+1,updated_at=${now} WHERE r.id=?6 AND r.user_id=?3
      AND EXISTS (SELECT 1 FROM ds_role_inheritance_runs j WHERE ${reviewClaim} AND r.revision=j.target_revision)`,
    id, confirmation, roleId, settings.json, settings.hash, settings.search));
  }
  if (choices.some(item => item.kind === "roleMemory")) {
    statements.push(query(db, actor, `INSERT INTO ds_role_memory_settings(user_id,role_ref,enabled,revision)
      SELECT ?3,?6,1,1 FROM ds_role_inheritance_runs j WHERE ${reviewClaim}
      ON CONFLICT(user_id,role_ref) DO NOTHING`, id, confirmation, roleId));
  }
  if (choices.some(item => item.kind === "profileMemory")) {
    statements.push(query(db, actor, `INSERT INTO ds_profile_memory_settings(user_id,enabled,revision)
      SELECT ?3,1,1 FROM ds_role_inheritance_runs j WHERE ${reviewClaim}
      ON CONFLICT(user_id) DO NOTHING`, id, confirmation));
  }
  statements.push(...writes, query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='confirmed',updated_at=?2,
    suggestions_json=NULL,result_role_id=?6,result_revision=(SELECT revision FROM ds_roles WHERE id=?6 AND user_id=?3),
    applied_json=(SELECT json_group_array(json(value)) FROM json_each(?7)
      WHERE value->>'$.id' IS NULL OR EXISTS(SELECT 1 FROM ds_intelligent_memory_facts WHERE memory_id=value->>'$.id' AND user_id=?3))
    WHERE ${reviewClaim}`, id, confirmation, roleId, JSON.stringify(receipts)));
  const [claim] = await db.batch(statements);
  const result = await readInheritanceRun(db, actor, id);
  if (!claim.results.length && (result.status !== "confirmed" || result.confirmationDigest !== confirmation)) {
    if (!row.roleId && result.status === "review") {
      const room = await query(db, actor, `SELECT 1 WHERE ${retrievalActor} AND ${allowance}`).first();
      if (!room) throw new HistoryError("ROLE_LIMIT_REACHED", 409);
    }
    throw inheritanceConflict();
  }
  return result;
}

export async function undoInheritance(db: D1Database, actor: EligibilityActor, id: string) {
  const row = await readInheritanceRun(db, actor, id);
  if (row.status === "undone") return row;
  const roleId = row.resultRoleId;
  if (row.status !== "confirmed" || !roleId || !row.confirmationDigest) throw inheritanceConflict();
  const statements = [query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET status='undone',updated_at=?2
    WHERE id=?4 AND ${ownRun} AND j.status='confirmed'`, id)];
  // Revision 1 denotes the accepted value. Subsequent edits and privacy decisions are preserved.
  for (const [table, scoped, kind] of [
    ["ds_role_memories", "source_branch_id=NULL,event_at=NULL", "roleMemory"],
    ["ds_profile_memories", "role_ref=NULL,visibility='private'", "profileMemory"],
  ] as const) {
    statements.push(query(db, actor, `UPDATE ${table} SET content=NULL,content_fingerprint=NULL,
      source_conversation_id=NULL,source_message_id=NULL,${scoped},authorized=0,deleted_at=${now},updated_at=${now},
      revision=revision+1 WHERE user_id=?3 AND role_ref=?5 AND deleted_at IS NULL AND revision=1
      AND id IN (SELECT item.value->>'$.id' FROM ds_role_inheritance_runs j JOIN json_each(j.applied_json) item
        WHERE ${undoClaim} AND item.value->>'$.kind'=?6)`, id, roleId, kind));
  }
  if (!row.roleId) {
    statements.push(query(db, actor, `UPDATE ds_roles AS r SET status='deleted',revision=revision+1,updated_at=${now}
      WHERE r.id=?5 AND r.user_id=?3 AND r.status='active' AND r.revision=?6
      AND NOT EXISTS (SELECT 1 FROM ds_default_roles d WHERE d.user_id=?3 AND d.role_ref=r.id)
      AND NOT EXISTS (SELECT 1 FROM ds_role_memories m WHERE m.user_id=?3 AND m.role_ref=r.id AND m.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM ds_profile_memories m WHERE m.user_id=?3 AND m.role_ref=r.id AND m.deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM ds_role_inheritance_runs j WHERE ${undoClaim})`, id, roleId, row.resultRevision));
  } else if (row.targetVersion && row.resultRevision !== row.targetRevision) {
    const role = await getRole(db, actor, roleId).catch(error => {
      if (error instanceof HistoryError && error.code === "ROLE_NOT_FOUND") return null;
      throw error;
    });
    if (role?.status === "active" && role.revision === row.resultRevision && role.version < versionLimit) {
      const prior = await getRoleVersion(db, actor, roleId, row.targetVersion);
      const settings = await settingsRecord(prior.fields);
      statements.push(query(db, actor, `UPDATE ds_roles SET settings_json=?7,settings_digest=?8,search_text=?9,
        version=version+1,revision=revision+1,updated_at=${now}
        WHERE id=?5 AND user_id=?3 AND status='active' AND revision=?6
        AND EXISTS (SELECT 1 FROM ds_role_inheritance_runs j WHERE ${undoClaim})`,
      id, roleId, row.resultRevision, settings.json, settings.hash, settings.search));
    }
  }
  statements.push(query(db, actor, `UPDATE ds_role_inheritance_runs AS j SET applied_json=NULL
    WHERE ${undoClaim} AND ${ownRun}`, id));
  await db.batch(statements);
  return readInheritanceRun(db, actor, id);
}
