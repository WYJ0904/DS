import { activeDsActor } from "../auth/store";
import { base64Url, digest, unixTime } from "../auth/tokens";
import {
  isBuiltinRoleRef, roleFieldLimits, roleSettingsByteLimit,
  type RoleDetails, type RoleInput, type RoleStatus, type RoleSummary, type RoleVersion,
} from "../contracts/ds-roles";
import { HistoryError } from "../ds-history/auth";

export const roleLimit = 300;
export const retainedRoleLimit = 500;
export const versionLimit = 256;
const encoder = new TextEncoder();
const fields = Object.keys(roleFieldLimits) as (keyof RoleInput)[];
const emptyRole: RoleInput = {
  name: "", description: "", personality: "", background: "", languageStyle: "", behavior: "", greeting: "",
};

type Actor = { userId: string; tokenDigest: string };
type RoleRow = Omit<RoleSummary, "name" | "description" | "greeting"> & { settings: string };
type Binding = string | number | null;

export class RoleError extends HistoryError {}
const invalid = () => new RoleError("INVALID_REQUEST", 400);
const notFound = () => new RoleError("ROLE_NOT_FOUND", 404);
const conflict = () => new RoleError("ROLE_REVISION_CONFLICT", 409);
const inactive = () => new RoleError("ROLE_INACTIVE", 409);
const duplicate = () => new RoleError("ROLE_IMPORT_DUPLICATE", 409);

const unlocked = "NOT EXISTS (SELECT 1 FROM ds_account_merge_locks WHERE user_id=?3)";
const guard = activeDsActor + " AND " + unlocked;
const rowFields = "id,version,revision,status,settings_json AS settings,created_at AS createdAt,updated_at AS updatedAt";
const summaryFields = "r.id,r.version,r.revision,r.status,r.created_at AS createdAt,r.updated_at AS updatedAt," +
  "json_extract(r.settings_json,'$.name') AS name,json_extract(r.settings_json,'$.description') AS description," +
  "json_extract(r.settings_json,'$.greeting') AS greeting";

function query(db: D1Database, actor: Actor, sql: string, ...values: Binding[]) {
  return db.prepare(sql).bind(actor.tokenDigest, unixTime(), actor.userId, ...values);
}

async function requireRoleActor(db: D1Database, actor: Actor) {
  const row = await query(db, actor, "SELECT " + activeDsActor + " AS active," + unlocked + " AS unlocked")
    .first<{ active: number; unlocked: number }>();
  if (!row?.active) throw new RoleError("SESSION_INVALID", 401);
  if (!row.unlocked) throw new RoleError("ROLE_ACCOUNT_LOCKED", 409);
}

export function hasDisallowedRoleCharacters(text: string) {
  // oxlint-disable-next-line eslint/no-control-regex -- Keep line breaks and tabs while rejecting other control characters.
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text);
}

export function isRoleField(key: string): key is keyof RoleInput {
  return Object.hasOwn(roleFieldLimits, key);
}

export function parseRoleFields(input: Record<string, unknown>, previous: RoleInput = emptyRole): RoleInput {
  if (Object.keys(input).some(key => !isRoleField(key))) throw invalid();
  const parsed = { ...emptyRole };
  for (const key of fields) {
    const value = Object.hasOwn(input, key) ? input[key] : previous[key];
    if (typeof value !== "string" || hasDisallowedRoleCharacters(value)
      || (key === "name" && /[\t\r\n]/.test(value))) throw invalid();

    const text = value.replace(/\r\n?/g, "\n").normalize("NFC").trim();
    const limit = roleFieldLimits[key];
    if (limit !== undefined && [...text].length > limit) throw new RoleError("ROLE_FIELD_TOO_LONG", 400);
    parsed[key] = text;
  }
  if (!parsed.name) throw invalid();
  if (encoder.encode(JSON.stringify(parsed)).byteLength > roleSettingsByteLimit) {
    throw new RoleError("ROLE_INSTRUCTIONS_TOO_LONG", 400);
  }
  return parsed;
}

export function parseImport(text: unknown): RoleInput {
  if (typeof text !== "string") throw invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw invalid(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
  return parseRoleFields(parsed as Record<string, unknown>);
}

const details = ({ settings, ...row }: RoleRow): RoleDetails => ({ ...row, ...JSON.parse(settings) as RoleInput });

export async function hasRoleSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ds_roles'").first());
}

export async function resolveRole(db: D1Database, actor: Actor, roleRef: string | null): Promise<RoleDetails | null> {
  if (!roleRef || isBuiltinRoleRef(roleRef)) return null;
  if (!await hasRoleSchema(db)) return null;
  const row = await query(db, actor, "SELECT " + rowFields + " FROM ds_roles WHERE user_id=?3 AND id=?4 AND " + guard, roleRef)
    .first<RoleRow>();
  return row ? details(row) : null;
}

export async function readDefaultRole(db: D1Database, userId: string): Promise<string | null> {
  if (!await hasRoleSchema(db)) return null;
  return db.prepare("SELECT role_ref FROM ds_default_roles WHERE user_id=?").bind(userId).first<string>("role_ref");
}

async function getOwnedRow(db: D1Database, actor: Actor, id: string) {
  const row = await query(db, actor, "SELECT " + rowFields + " FROM ds_roles WHERE user_id=?3 AND id=?4 AND " + guard, id)
    .first<RoleRow>();
  if (row) return row;
  await requireRoleActor(db, actor);
  throw notFound();
}

export async function getRole(db: D1Database, actor: Actor, id: string) {
  return details(await getOwnedRow(db, actor, id));
}

type Position = { createdAt: string; id: string };
function readCursor(cursor: string | null): Position | null {
  if (cursor === null) return null;
  if (!/^[A-Za-z0-9_-]{1,1800}$/.test(cursor)) throw invalid();
  let value: Position;
  try {
    const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as Position;
  } catch { throw invalid(); }
  if (!value || typeof value.id !== "string" || !value.id || value.id.length > 256
    || typeof value.createdAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value.createdAt)) {
    throw invalid();
  }
  return value;
}

function positionPage<T extends Position>(results: T[], limit: number) {
  const items = results.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = results.length > limit && last
    ? base64Url(encoder.encode(JSON.stringify({ createdAt: last.createdAt, id: last.id }))) : null;
  return { items, nextCursor };
}

export async function listRoles(db: D1Database, actor: Actor, status: RoleStatus | "all", term: string, limit: number,
  cursor: string | null) {
  const position = readCursor(cursor);
  const stateFilter = status === "all" ? "" : " AND r.status=?5";
  const search = term.normalize("NFC").toLowerCase();
  const [result, defaultRows] = await db.batch([
    query(db, actor, "SELECT " + summaryFields + " FROM ds_roles r WHERE r.user_id=?3 AND " + guard + stateFilter +
      " AND (?4='' OR instr(r.search_text,?4)>0) AND (?6 IS NULL OR (r.created_at,r.id)<(?6,?7))" +
      " ORDER BY r.created_at DESC,r.id DESC LIMIT ?8",
    search, status, position?.createdAt ?? null, position?.id ?? null, limit + 1),
    query(db, actor, "SELECT (SELECT role_ref FROM ds_default_roles WHERE user_id=?3) AS defaultRoleRef WHERE " + guard),
  ]);
  const account = defaultRows.results[0] as { defaultRoleRef: string | null } | undefined;
  if (!account) await requireRoleActor(db, actor);
  const page = positionPage(result.results as RoleSummary[], limit);
  return { roles: page.items, defaultRoleRef: account?.defaultRoleRef ?? null, nextCursor: page.nextCursor };
}

export async function roleConversations(db: D1Database, actor: Actor, id: string, limit: number, cursor: string | null) {
  const position = readCursor(cursor);
  await getOwnedRow(db, actor, id);
  const { results } = await query(db, actor, "SELECT c.id,c.title,c.updated_at AS updatedAt,c.created_at AS createdAt," +
    " c.archived_at AS archivedAt,c.deleted_at AS deletedAt FROM conversations c WHERE c.user_id=?3 AND c.role_ref=?4 AND " + guard +
    " AND (?5 IS NULL OR (c.created_at,c.id)<(?5,?6)) ORDER BY c.created_at DESC,c.id DESC LIMIT ?7",
  id, position?.createdAt ?? null, position?.id ?? null, limit + 1)
    .all<Position & { title: string; updatedAt: string; archivedAt: string | null; deletedAt: string | null }>();
  const page = positionPage(results, limit);
  return { conversations: page.items, nextCursor: page.nextCursor };
}

export async function roleVersions(db: D1Database, actor: Actor, id: string, limit: number, cursor: number | null) {
  await getOwnedRow(db, actor, id);
  const { results } = await query(db, actor, "SELECT v.version,v.created_at AS createdAt FROM ds_role_versions v " +
    "JOIN ds_roles r ON r.id=v.role_id WHERE r.id=?4 AND r.user_id=?3 AND " + guard +
    " AND (?5 IS NULL OR v.version<?5) ORDER BY v.version DESC LIMIT ?6", id, cursor, limit + 1)
    .all<Omit<RoleVersion, "fields">>();
  const versions = results.slice(0, limit);
  return { versions, nextCursor: results.length > limit ? String(versions.at(-1)?.version) : null };
}

export async function getRoleVersion(db: D1Database, actor: Actor, id: string, version: number): Promise<RoleVersion> {
  const row = await query(db, actor, "SELECT v.settings_json AS settings,v.version,v.created_at AS createdAt " +
    "FROM ds_role_versions v JOIN ds_roles r ON r.id=v.role_id WHERE r.id=?4 AND r.user_id=?3 AND v.version=?5 AND " + guard,
  id, version).first<Omit<RoleVersion, "fields"> & { settings: string }>();
  if (!row) {
    await requireRoleActor(db, actor);
    throw notFound();
  }
  const { settings, ...versionInfo } = row;
  return { ...versionInfo, fields: JSON.parse(settings) as RoleInput };
}

async function findDuplicate(db: D1Database, actor: Actor, settingsDigest: string) {
  return query(db, actor, "SELECT id FROM ds_roles WHERE user_id=?3 AND status!='deleted' AND settings_digest=?4 AND " +
    guard + " ORDER BY created_at,id LIMIT 1", settingsDigest).first<string>("id");
}

export async function previewImport(db: D1Database, actor: Actor, fields: RoleInput) {
  await requireRoleActor(db, actor);
  return { fields, duplicateRoleId: await findDuplicate(db, actor, await digest(JSON.stringify(fields))) };
}

type Creation = { kind: "create" | "import"; fields: RoleInput } | { kind: "copy"; sourceId: string };

export async function createRole(db: D1Database, actor: Actor, requestId: string, creation: Creation) {
  const requestDigest = await digest(JSON.stringify(creation));
  const replay = async () => {
    const saved = await query(db, actor, "SELECT " + rowFields + ",request_digest AS requestDigest" +
      " FROM ds_roles WHERE user_id=?3 AND request_id=?4 AND " + guard, requestId).first<RoleRow & { requestDigest: string }>();
    if (!saved) return null;
    const { requestDigest: priorDigest, ...role } = saved;
    if (priorDigest !== requestDigest) throw new RoleError("ROLE_REQUEST_CONFLICT", 409);
    return details(role);
  };
  const previous = await replay();
  if (previous) return previous;

  const source = creation.kind === "copy" ? await getOwnedRow(db, actor, creation.sourceId) : null;
  if (source?.status === "deleted") throw inactive();
  const settings = source?.settings ?? JSON.stringify(creation.kind === "copy" ? emptyRole : creation.fields);
  const settingsDigest = await digest(settings);
  const { name, description } = JSON.parse(settings) as RoleInput;
  const row = await query(db, actor, "INSERT INTO ds_roles(id,user_id,request_id,request_digest,settings_json,settings_digest,search_text)" +
    " SELECT ?4,?3,?5,?6,?7,?8,?9 WHERE " + guard +
    " AND (?10 IS NULL OR EXISTS(SELECT 1 FROM ds_roles WHERE user_id=?3 AND id=?10 AND revision=?11 AND status!='deleted'))" +
    " AND (?12=0 OR NOT EXISTS(SELECT 1 FROM ds_roles WHERE user_id=?3 AND status!='deleted' AND settings_digest=?8))" +
    " AND (SELECT count(*) FROM ds_roles WHERE user_id=?3)<" + retainedRoleLimit +
    " AND (SELECT count(*) FROM ds_roles WHERE user_id=?3 AND status!='deleted')<" + roleLimit +
    " ON CONFLICT(user_id,request_id) DO NOTHING RETURNING " + rowFields,
  crypto.randomUUID(), requestId, requestDigest, settings, settingsDigest, (name + "\n" + description).toLowerCase(),
  source?.id ?? null, source?.revision ?? null, creation.kind === "import" ? 1 : 0).first<RoleRow>();
  if (row) return details(row);
  const repeated = await replay();
  if (repeated) return repeated;
  await requireRoleActor(db, actor);
  if (source && (await getOwnedRow(db, actor, source.id)).revision !== source.revision) throw conflict();
  if (creation.kind === "import" && await findDuplicate(db, actor, settingsDigest)) throw duplicate();
  throw new RoleError("ROLE_LIMIT_REACHED", 409);
}

type Mutation =
  | { kind: "edit"; fields: Record<string, unknown> }
  | { kind: "archive" | "restore" | "delete" };

export async function mutateRole(db: D1Database, actor: Actor, id: string, revision: number, mutation: Mutation) {
  const prior = await getOwnedRow(db, actor, id);
  if (prior.revision !== revision) throw conflict();
  if (prior.status === "deleted" || (mutation.kind === "archive" && prior.status !== "active")
    || (mutation.kind === "restore" && prior.status !== "archived")) throw inactive();
  const status = mutation.kind === "archive" ? "archived" : mutation.kind === "restore" ? "active"
    : mutation.kind === "delete" ? "deleted" : prior.status;
  const next = mutation.kind === "edit" ? parseRoleFields(mutation.fields, JSON.parse(prior.settings) as RoleInput) : null;
  const settings = next ? JSON.stringify(next) : prior.settings;
  const changed = settings !== prior.settings;
  if (changed && prior.version >= versionLimit) throw new RoleError("ROLE_VERSION_LIMIT_REACHED", 409);
  const row = await query(db, actor, "UPDATE ds_roles SET status=?6,revision=revision+1,version=version+?7,settings_json=?8," +
    " settings_digest=coalesce(?9,settings_digest),search_text=coalesce(?10,search_text)," +
    " updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?4 AND user_id=?3 AND revision=?5 AND " + guard +
    " RETURNING " + rowFields, id, revision, status, changed ? 1 : 0, settings, changed ? await digest(settings) : null,
  next ? (next.name + "\n" + next.description).toLowerCase() : null).first<RoleRow>();
  if (row) return details(row);
  await requireRoleActor(db, actor);
  throw conflict();
}

export async function setDefaultRole(db: D1Database, actor: Actor, ref: string | null) {
  await requireRoleActor(db, actor);
  if (ref === null) {
    await query(db, actor, "DELETE FROM ds_default_roles WHERE user_id=?3 AND " + guard).run();
    return null;
  }
  const row = await query(db, actor, "INSERT INTO ds_default_roles(user_id,role_ref) SELECT ?3,?4 WHERE " + guard +
    " AND (?5=1 OR EXISTS(SELECT 1 FROM ds_roles WHERE user_id=?3 AND id=?4 AND status='active'))" +
    " ON CONFLICT(user_id) DO UPDATE SET role_ref=excluded.role_ref RETURNING role_ref",
  ref, isBuiltinRoleRef(ref) ? 1 : 0).first<string>("role_ref");
  if (row) return row;
  await getOwnedRow(db, actor, ref);
  throw inactive();
}
