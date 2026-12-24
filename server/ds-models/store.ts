import { activeDsActor, taskActorSql } from "../auth/store";
import { createToken, unixTime } from "../auth/tokens";
import type {
  ChatModel, ChatModelAvailability, ManagedConnection, ManagedModel, ModelCategory, ModelChatCompatibility, ModelPolicy,
  ModelPresentation, ModelProvider, ModelRegistry,
} from "../contracts/ds-models";
import { activeAdmin, adminArgs, type AdminActor } from "../ds-admin/actor";
import type { EligibilityActor } from "../ds-eligibility/store";
import { approvedWalletTestAccount, hasApprovedWalletTestAccount, type WalletTestEnvironment } from "../ds-wallet/test-account";
import { catalogDefaults, modelChatCompatibility } from "./catalog";
import { decryptCredential, type CredentialEnvironment, type EncryptedCredential } from "./credentials";
import type { DiscoveredModel } from "./discovery";
import { openAIModelMetadata } from "./openai-catalog";
import { modelVisible } from "./policy";
import { resolveThinkingCapability } from "./thinking";

export interface ResolvedModel extends Pick<ChatModel, "id" | "name" | "provider" | "externalId" | "thinkingCapability"> {
  snapshot: ChatModel;
  apiKey: string;
  inputTokenLimit: number | null;
  contextWindow: number | null;
  outputTokenLimit: number | null;
  thinking: boolean | null;
  revision: number;
  credentialRevision: number;
  connectionRevision: number;
  discoveryGeneration: number;
  testAccess?: true;
}

interface ConnectionRow extends EncryptedCredential {
  provider: ModelProvider;
  name: string;
  state: "enabled" | "disabled" | "removed";
  revision: number;
  credentialRevision: number;
  discoveredAt: number;
}

type ModelRow = Omit<ManagedModel, keyof ModelPresentation | "available" | "providerGenerationUnavailable"
    | "enabled" | "removed" | "thinking" | "thinkingCapability" | "chatCompatibility">
  & PresentationRow & {
  available: 0 | 1;
  enabled: 0 | 1;
  removed: 0 | 1;
  thinking: 0 | 1 | null;
  providerGenerationUnavailable: 0 | 1;
};

type PresentationRow = {
  category: ModelCategory | null;
  family: string | null;
  version: string | null;
  recommended: 0 | 1;
  sortOrder: number;
  chatCompatibility: ModelChatCompatibility | null;
  effortMetadata: string | null;
};

const identityFields = "m.id,m.provider,m.external_id AS externalId,coalesce(m.custom_name,m.discovered_name) AS name";
const presentationFields = `m.catalog_category AS category,m.catalog_family AS family,m.catalog_version AS version,
  m.recommended,m.sort_order AS sortOrder,m.chat_compatibility AS chatCompatibility,m.effort_metadata AS effortMetadata`;
// Count only actual dispatches that establish whether this exact model can be reached.
// Earlier ledger entries can inform the original connection until its first rediscovery.
const providerGenerationUnavailable = `coalesce((
  SELECT e.error_code IS 'PROVIDER_MODEL_UNAVAILABLE' FROM ds_generation_events e
  WHERE e.model_id=m.id AND e.provider=m.provider AND e.credential_revision=c.credential_revision
    AND (e.discovery_generation=c.discovery_generation OR (
      e.discovery_generation IS NULL AND c.discovery_generation=1 AND e.started_at>=c.discovered_at
    ))
    AND e.attempts>0 AND (e.outcome='completed' OR (e.outcome='failed' AND e.error_code='PROVIDER_MODEL_UNAVAILABLE'
      AND (e.upstream_status=404 OR e.discovery_generation IS NULL)))
  ORDER BY e.started_at DESC,e.rowid DESC LIMIT 1
),0) AS providerGenerationUnavailable`;
const rolloutSettings = `coalesce(rollout.mode,m.mode) AS mode,coalesce(rollout.percent,m.percent) AS percent`;
const modelFields = `${identityFields},${presentationFields},m.enabled,m.available,m.removed,${rolloutSettings},m.revision,
  m.input_token_limit AS inputTokenLimit,m.output_token_limit AS outputTokenLimit,m.context_window AS contextWindow,
  m.thinking,${providerGenerationUnavailable},
  CASE WHEN m.verified_credential_revision=c.credential_revision THEN m.verified_at END AS verifiedAt`;

const registeredCatalog = "FROM ds_models m JOIN ds_model_connections c ON c.provider=m.provider";
const catalog = `${registeredCatalog}
  LEFT JOIN ds_openai_rollout rollout ON m.provider='openai' AND rollout.model_id=m.id
    AND rollout.credential_revision=c.credential_revision`;
const visibleCatalog = `${catalog} WHERE c.state<>'removed' AND m.removed=0 AND ${activeDsActor}`;
const openAiVerified = `(m.provider<>'openai' OR (m.verified_at IS NOT NULL AND m.verified_credential_revision=c.credential_revision))`;
const enabledModel = `c.state='enabled' AND m.enabled=1 AND ${openAiVerified}`;

function generationCatalog(staffTest: boolean) {
  return `${visibleCatalog} AND m.available=1 AND ((${enabledModel})${staffTest ? " OR m.provider='openai'" : ""})`;
}
const staffFlag = `EXISTS (SELECT 1 FROM ds_access_roles WHERE user_id=?3 AND role IN ('admin','super_admin')) AS staff`;
const policyFields = `${rolloutSettings},m.rollout_key AS rolloutKey,m.rollout_algorithm AS rolloutAlgorithm,${staffFlag}`;

type LiveModel = ModelPolicy & {
  rolloutKey: string;
  rolloutAlgorithm: "sha256-uint32-v1";
  staff: 0 | 1;
};
type CatalogAvailabilityRow = Pick<ModelRow, "provider" | "externalId" | "enabled" | "available" | "chatCompatibility"
  | "providerGenerationUnavailable"> & {
  connectionEnabled: 0 | 1;
};
type ChatCatalogRow = Pick<ModelRow, "id" | "name" | "outputTokenLimit" | "thinking"> & LiveModel & CatalogAvailabilityRow & PresentationRow;
type LiveCredential = Omit<ResolvedModel, "snapshot" | "apiKey" | "thinking" | "thinkingCapability">
  & ChatCatalogRow & EncryptedCredential;

function compatibility(row: Pick<ModelRow, "provider" | "externalId" | "chatCompatibility">) {
  return modelChatCompatibility(row.provider, row.externalId, row.chatCompatibility);
}

function presentation(row: PresentationRow & Pick<ModelRow, "provider" | "externalId">): ModelPresentation {
  const { category, family, version, recommended, sortOrder } = row;
  const labels = category === null ? catalogDefaults(row.provider, row.externalId, compatibility(row)) : { category, family, version };
  return { ...labels, recommended: recommended === 1, sortOrder };
}

function thinkingCapability(row: Pick<ModelRow, "provider" | "externalId" | "effortMetadata" | "outputTokenLimit" | "thinking">) {
  return resolveThinkingCapability(row.provider, row.externalId, row.effortMetadata, row.outputTokenLimit,
    row.thinking === null ? null : row.thinking === 1);
}

function availability(row: CatalogAvailabilityRow): ChatModelAvailability {
  if (compatibility(row) !== "text_chat") return "unsupported";
  if (!row.connectionEnabled || !row.enabled) return "disabled";
  return row.available && !row.providerGenerationUnavailable ? "ready" : "provider_unavailable";
}

function chatView(row: ChatCatalogRow): ChatModel {
  const { id, name, provider, externalId } = row;
  return { id, name, provider, externalId, ...presentation(row), availability: availability(row), thinkingCapability: thinkingCapability(row) };
}

function visible(model: LiveModel, actor: EligibilityActor) {
  return modelVisible(model, actor.userId, model.staff === 1);
}

export async function listChatModels(db: D1Database, actor: EligibilityActor, openAIEnabled = false,
  env: WalletTestEnvironment = {}): Promise<ChatModel[]> {
  const result = await db.prepare(`SELECT ${identityFields},${presentationFields},${policyFields},
    m.enabled,m.available,${providerGenerationUnavailable},c.state='enabled' AS connectionEnabled,
    m.output_token_limit AS outputTokenLimit,m.thinking
    ${taskActorSql(actor, visibleCatalog)} AND (m.provider<>'openai' OR (?4 AND ${enabledModel}))
    ORDER BY m.sort_order,name,m.id`).bind(actor.tokenDigest, unixTime(), actor.userId, openAIEnabled ? 1 : 0).all<ChatCatalogRow>();
  const testAccess = await hasApprovedWalletTestAccount(db, actor, env);
  const included = await Promise.all(result.results.map(model => testAccess || visible(model, actor)));
  return result.results.filter((model, index) => included[index] && (model.staff === 1 || availability(model) === "ready")).map(chatView);
}

/** Only IDs that ordinary users may see in the full rollout belong in the anonymous price directory. */
export async function listPublicDeepSeekModelIds(db: D1Database) {
  const { results } = await db.prepare(`SELECT m.external_id AS externalId ${registeredCatalog}
    WHERE m.provider='deepseek' AND ${enabledModel} AND m.available=1 AND m.removed=0
      AND (m.mode='all' OR (m.mode='percentage' AND m.percent=100))
      AND coalesce(m.chat_compatibility,'text_chat')='text_chat'
    ORDER BY m.external_id`).all<{ externalId: string }>();
  return results.map(row => row.externalId).filter(id => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id));
}

export async function readChatModelAvailability(db: D1Database, actor: EligibilityActor, id: string) {
  const row = await db.prepare(`SELECT m.provider,m.external_id AS externalId,${policyFields},
    m.enabled,m.available,${providerGenerationUnavailable},
    (c.state='enabled' AND ${openAiVerified}) AS connectionEnabled,m.chat_compatibility AS chatCompatibility
    ${visibleCatalog} AND m.id=?4`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, id).first<CatalogAvailabilityRow & LiveModel>();
  return row && await visible(row, actor) ? availability(row) : null;
}

async function resolve(db: D1Database, env: CredentialEnvironment, actor: EligibilityActor, id: string, staff: boolean) {
  const row = await db.prepare(`SELECT ${identityFields},${policyFields},${presentationFields},
    m.input_token_limit AS inputTokenLimit,m.output_token_limit AS outputTokenLimit,m.context_window AS contextWindow,m.thinking,
    m.enabled,m.available,c.state='enabled' AS connectionEnabled,${providerGenerationUnavailable},
    m.revision,c.credential_revision AS credentialRevision,c.revision AS connectionRevision,c.discovery_generation AS discoveryGeneration,
    c.ciphertext,c.nonce,c.key_version AS keyVersion
    ${taskActorSql(actor, generationCatalog(staff))} AND m.id=?4`).bind(actor.tokenDigest, unixTime(), actor.userId, id).first<LiveCredential>();
  if (!row || (staff ? !row.staff : row.providerGenerationUnavailable)
    || compatibility(row) !== "text_chat"
    || (row.provider === "openai" && env.DS_OPENAI_GENERATION_ENABLED !== "true")) return null;
  const testAccess = !await visible(row, actor);
  if (testAccess && !await hasApprovedWalletTestAccount(db, actor, env)) return null;
  const apiKey = await decryptCredential(env, row.provider, row);
  const { externalId, inputTokenLimit, contextWindow, outputTokenLimit, thinking, revision, credentialRevision, connectionRevision,
    discoveryGeneration } = row;
  const snapshot = chatView(row);
  return {
    id: row.id, name: row.name, provider: row.provider, externalId, snapshot, apiKey, inputTokenLimit, contextWindow, outputTokenLimit,
    revision, credentialRevision, connectionRevision, discoveryGeneration,
    thinking: thinking === null ? null : thinking === 1, thinkingCapability: snapshot.thinkingCapability,
    ...(testAccess ? { testAccess: true } : {}),
  } satisfies ResolvedModel;
}

export const resolveChatModel = (db: D1Database, env: CredentialEnvironment, actor: EligibilityActor, id: string) =>
  resolve(db, env, actor, id, false);

export const resolveStaffModel = (db: D1Database, env: CredentialEnvironment, actor: EligibilityActor, id: string) =>
  resolve(db, env, actor, id, true);

export async function isCurrentModel(db: D1Database, actor: EligibilityActor, model: ResolvedModel, staff = false) {
  const row = await db.prepare(`SELECT m.provider,${policyFields},${providerGenerationUnavailable} ${taskActorSql(actor, generationCatalog(staff))}
    AND m.id=?4 AND m.revision=?5 AND c.credential_revision=?6
    ${model.testAccess ? `AND ${approvedWalletTestAccount}` : ""}
    AND (m.provider<>'openai' OR (c.revision=?7 AND c.discovery_generation=?8))`)
    .bind(actor.tokenDigest, unixTime(), actor.userId, model.id, model.revision, model.credentialRevision,
      model.connectionRevision, model.discoveryGeneration)
    .first<LiveModel & Pick<ModelRow, "providerGenerationUnavailable" | "provider">>();
  return Boolean(row && (staff ? row.staff : !row.providerGenerationUnavailable) && (model.testAccess || await visible(row, actor)));
}

export async function recordModelVerified(db: D1Database, actor: EligibilityActor, model: ResolvedModel) {
  const result = await db.prepare(`UPDATE ds_models SET verified_at=?2,verified_credential_revision=?6
    WHERE id=?4 AND revision=?5 AND available=1 AND removed=0 AND EXISTS (
      SELECT 1 FROM ds_model_connections c WHERE c.provider=ds_models.provider AND c.credential_revision=?6
        AND ((c.provider<>'openai' AND c.state='enabled' AND ds_models.enabled=1)
          OR (c.provider='openai' AND c.state<>'removed' AND c.revision=?7 AND c.discovery_generation=?8 AND ${activeAdmin})))`)
    .bind(...adminArgs(actor), model.id, model.revision, model.credentialRevision, model.connectionRevision, model.discoveryGeneration).run();
  return result.meta.changes === 1;
}

export function readConnection(db: D1Database, provider: ModelProvider) {
  return db.prepare(`SELECT provider,name,state,ciphertext,nonce,key_version AS keyVersion,
    revision,credential_revision AS credentialRevision,discovered_at AS discoveredAt
    FROM ds_model_connections WHERE provider=?`).bind(provider).first<ConnectionRow>();
}

export async function readRegistry(db: D1Database, actor: AdminActor): Promise<ModelRegistry | null> {
  const [authorization, connections, models] = await db.batch([
    db.prepare(`SELECT ${activeAdmin} AS authorized`).bind(...adminArgs(actor)),
    db.prepare(`SELECT provider,name,state='enabled' AS enabled,discovered_at AS discoveredAt,revision
      FROM ds_model_connections WHERE state<>'removed' AND ${activeAdmin} ORDER BY provider`).bind(...adminArgs(actor)),
    db.prepare(`SELECT ${modelFields} ${catalog} WHERE c.state<>'removed' AND ${activeAdmin} ORDER BY name,m.id`).bind(...adminArgs(actor)),
  ]);
  if (!(authorization.results[0] as { authorized: number }).authorized) return null;
  const rows = connections.results as Array<Omit<ManagedConnection, "maskedKey" | "models" | "enabled"> & { enabled: 0 | 1 }>;
  const modelRows = models.results as ModelRow[];
  return {
    connections: rows.map(row => ({
      ...row, enabled: row.enabled === 1, maskedKey: "••••••••",
      models: modelRows.filter(model => model.provider === row.provider).map(model => {
        const { id, name, provider, externalId, enabled, available, removed, mode, percent, revision,
          inputTokenLimit, outputTokenLimit, contextWindow, thinking, verifiedAt } = model;
        return {
          id, name, provider, externalId, mode, percent, revision, inputTokenLimit, outputTokenLimit, contextWindow, verifiedAt,
          ...presentation(model), enabled: enabled === 1, available: available === 1, removed: removed === 1,
          providerGenerationUnavailable: model.providerGenerationUnavailable === 1,
          thinking: thinking === null ? null : thinking === 1, thinkingCapability: thinkingCapability(model),
          chatCompatibility: compatibility(model),
          ...(provider === "openai" ? { openAIPublishedPrice: openAIModelMetadata(externalId)?.publishedPrice } : {}),
        };
      }),
    })),
  };
}

function auditConnection(db: D1Database, actor: AdminActor, operation: string, provider: ModelProvider,
  action: string, policy?: ModelPolicy) {
  return db.prepare(`INSERT INTO ds_model_events(operation_id,actor_user_id,provider,action,enabled,mode,percent)
    SELECT ?1,?2,provider,?4,state='enabled',?5,?6 FROM ds_model_connections WHERE provider=?3 AND operation_id=?1`)
    .bind(operation, actor.userId, provider, action, policy?.mode ?? null, policy?.percent ?? null);
}

interface DiscoveryWrite {
  provider: ModelProvider;
  previous: ConnectionRow | null;
  name: string;
  models: DiscoveredModel[];
  credential: EncryptedCredential | null;
  initialPolicy: ModelPolicy | null;
}

export async function saveDiscovery(db: D1Database, actor: AdminActor, input: DiscoveryWrite) {
  const { provider, previous, name, credential, initialPolicy } = input;
  const operation = crypto.randomUUID();
  const actorParams = adminArgs(actor);
  const imported = initialPolicy !== null;
  const action = imported ? "import" : credential ? "rotate" : "rediscover";
  const values = input.models.map(model => ({ ...model, id: crypto.randomUUID(), rolloutKey: createToken() }));
  const serialized = JSON.stringify(values);
  const change = previous
    ? db.prepare(`UPDATE ds_model_connections SET name=?6,
        state=CASE WHEN state<>'removed' THEN state WHEN provider='openai' THEN 'disabled' ELSE 'enabled' END,
        ciphertext=coalesce(?7,ciphertext),nonce=coalesce(?8,nonce),key_version=coalesce(?9,key_version),
        credential_revision=credential_revision+(?7 IS NOT NULL),revision=revision+1,discovered_at=?2,operation_id=?10,
        discovery_generation=discovery_generation+1
        WHERE provider=?4 AND revision=?5 AND ${activeAdmin}`)
      .bind(...actorParams, provider, previous.revision, name, credential?.ciphertext ?? null,
        credential?.nonce ?? null, credential?.keyVersion ?? null, operation)
    : db.prepare(`INSERT INTO ds_model_connections (
        provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,discovered_at,operation_id
      ) SELECT ?4,?5,CASE WHEN ?4='openai' THEN 'disabled' ELSE 'enabled' END,?6,?7,?8,1,1,?2,?9
      WHERE ${activeAdmin} ON CONFLICT(provider) DO NOTHING`)
      .bind(...actorParams, provider, name, credential?.ciphertext ?? null, credential?.nonce ?? null,
        credential?.keyVersion ?? null, operation);
  const fence = "EXISTS (SELECT 1 FROM ds_model_connections WHERE provider=?1 AND operation_id=?2)";
  const [result] = await db.batch([
    change,
    db.prepare(`UPDATE ds_models SET available=0,revision=revision+1,operation_id=?2
      WHERE provider=?1 AND available=1 AND ${fence} AND external_id NOT IN (
        SELECT value->>'$.externalId' FROM json_each(?3)
      )`).bind(provider, operation, serialized),
    db.prepare(`INSERT INTO ds_models (
        id,provider,external_id,discovered_name,input_token_limit,output_token_limit,context_window,thinking,
        mode,percent,rollout_key,operation_id,chat_compatibility,effort_metadata,enabled
      ) SELECT value->>'$.id',?1,value->>'$.externalId',value->>'$.name',value->>'$.inputTokenLimit',
        value->>'$.outputTokenLimit',value->>'$.contextWindow',value->>'$.thinking',?4,?5,value->>'$.rolloutKey',?2,
        value->>'$.chatCompatibility',value->>'$.effortMetadata',CASE WHEN ?1='openai' THEN 0 ELSE 1 END
      FROM json_each(?3) WHERE ${fence}
      ON CONFLICT(provider,external_id) DO UPDATE SET
        discovered_name=excluded.discovered_name,input_token_limit=excluded.input_token_limit,
        output_token_limit=excluded.output_token_limit,context_window=excluded.context_window,thinking=excluded.thinking,
        chat_compatibility=excluded.chat_compatibility,effort_metadata=excluded.effort_metadata,
        available=1,revision=ds_models.revision+1,operation_id=excluded.operation_id,
        enabled=CASE WHEN ?6=1 AND excluded.provider='openai' THEN 0 ELSE ds_models.enabled END,
        mode=CASE WHEN ?6=1 AND ds_models.removed=0 THEN excluded.mode ELSE ds_models.mode END,
        percent=CASE WHEN ?6=1 AND ds_models.removed=0 THEN excluded.percent ELSE ds_models.percent END`)
      .bind(provider, operation, serialized, initialPolicy?.mode ?? "admins", initialPolicy?.percent ?? 0, imported ? 1 : 0),
    auditConnection(db, actor, operation, provider, action, initialPolicy ?? undefined),
  ]);
  return result.meta.changes === 1;
}

export async function updateConnection(db: D1Database, actor: AdminActor, provider: ModelProvider, revision: number,
  update: { name: string; enabled: boolean } | null) {
  const operation = crypto.randomUUID();
  const args = [...adminArgs(actor), provider, revision, operation];
  const change = update
    ? db.prepare(`UPDATE ds_model_connections SET name=?7,state=?8,revision=revision+1,operation_id=?6
        WHERE provider=?4 AND revision=?5 AND state<>'removed' AND ${activeAdmin}`)
      .bind(...args, update.name, update.enabled ? "enabled" : "disabled")
    : db.prepare(`UPDATE ds_model_connections SET state='removed',ciphertext=NULL,nonce=NULL,key_version=NULL,
        credential_revision=credential_revision+1,revision=revision+1,operation_id=?6
        WHERE provider=?4 AND revision=?5 AND state<>'removed' AND ${activeAdmin}`).bind(...args);
  const mutations = [change];
  if (!update) {
    mutations.push(db.prepare(`UPDATE ds_models SET available=0,mode='admins',percent=0,revision=revision+1,
      verified_at=NULL,verified_credential_revision=NULL,operation_id=?2 WHERE provider=?1 AND EXISTS (
        SELECT 1 FROM ds_model_connections WHERE provider=?1 AND operation_id=?2
      )`).bind(provider, operation));
  }
  mutations.push(auditConnection(db, actor, operation, provider, update ? "update_connection" : "remove_connection"));
  const [result] = await db.batch(mutations);
  return result.meta.changes === 1;
}

type ModelChange =
  | ({ action: "update_model"; name: string; enabled: boolean; presentation?: ModelPresentation } & ModelPolicy)
  | { action: "remove_model" | "restore_model" };

export async function updateModel(db: D1Database, actor: AdminActor, id: string, revision: number, change: ModelChange) {
  const operation = crypto.randomUUID();
  const fence = `WHERE id=?4 AND revision=?5 AND ${activeAdmin} AND EXISTS (
    SELECT 1 FROM ds_model_connections c WHERE c.provider=ds_models.provider AND c.state<>'removed'
  )`;
  const args = [...adminArgs(actor), id, revision, operation];
  const setting = change.action === "update_model"
    ? db.prepare(`UPDATE ds_models SET custom_name=nullif(?7,discovered_name),enabled=?8,
        mode=CASE WHEN provider='openai' THEN 'admins' ELSE ?9 END,
        percent=CASE WHEN provider='openai' THEN 0 ELSE ?10 END,
        catalog_category=coalesce(?11,catalog_category),
        catalog_family=CASE WHEN ?11 IS NULL THEN catalog_family ELSE ?12 END,
        catalog_version=CASE WHEN ?11 IS NULL THEN catalog_version ELSE ?13 END,
        recommended=coalesce(?14,recommended),sort_order=coalesce(?15,sort_order),
        revision=revision+1,operation_id=?6 ${fence} AND removed=0 AND (provider<>'openai' OR ((?9='admins' AND ?8=0) OR (
          chat_compatibility='text_chat' AND (enabled=1 OR EXISTS (SELECT 1 FROM ds_model_connections c
            WHERE c.provider=ds_models.provider AND c.credential_revision=ds_models.verified_credential_revision
              AND ds_models.verified_at IS NOT NULL)))))`)
      .bind(...args, change.name, change.enabled ? 1 : 0, change.mode, change.percent,
        change.presentation?.category ?? null, change.presentation?.family ?? null,
        change.presentation?.version ?? null, change.presentation ? Number(change.presentation.recommended) : null,
        change.presentation?.sortOrder ?? null)
    : db.prepare(`UPDATE ds_models SET removed=?7,enabled=CASE WHEN provider='openai' THEN 0 ELSE ?8 END,mode='admins',percent=0,
        verified_at=NULL,verified_credential_revision=NULL,revision=revision+1,operation_id=?6
        ${fence} AND removed<>?7`)
      .bind(...args, change.action === "remove_model" ? 1 : 0, change.action === "remove_model" ? 0 : 1);
  const rollout = change.action === "update_model" && change.mode !== "admins"
    ? db.prepare(`INSERT INTO ds_openai_rollout(model_id,credential_revision,mode,percent)
      SELECT m.id,c.credential_revision,?3,?4 FROM ds_models m JOIN ds_model_connections c USING(provider)
        WHERE m.id=?1 AND m.operation_id=?2 AND m.provider='openai'
      ON CONFLICT(model_id) DO UPDATE SET credential_revision=excluded.credential_revision,
        mode=excluded.mode,percent=excluded.percent`).bind(id, operation, change.mode, change.percent)
    : db.prepare(`DELETE FROM ds_openai_rollout WHERE model_id=?1
      AND EXISTS (SELECT 1 FROM ds_models WHERE id=?1 AND operation_id=?2)`).bind(id, operation);
  const [result] = await db.batch([
    setting,
    rollout,
    db.prepare(`INSERT INTO ds_model_events(operation_id,actor_user_id,provider,model_id,action,enabled,mode,percent)
      SELECT ?1,?2,m.provider,m.id,?4,m.enabled,coalesce(r.mode,m.mode),coalesce(r.percent,m.percent)
      FROM ds_models m LEFT JOIN ds_openai_rollout r ON r.model_id=m.id WHERE m.id=?3 AND m.operation_id=?1`)
      .bind(operation, actor.userId, id, change.action),
  ]);
  return result.meta.changes === 1;
}
