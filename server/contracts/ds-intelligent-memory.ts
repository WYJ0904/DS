export const intelligentMemoryOperations = [
  "create", "update", "delete", "supersede", "merge", "confirm", "revoke", "change_scope", "no_action", "clarification_required",
] as const;
export type IntelligentMemoryOperationType = (typeof intelligentMemoryOperations)[number];
export const intelligentMemoryLayers = ["profile", "role", "conversation"] as const;
export type IntelligentMemoryLayer = (typeof intelligentMemoryLayers)[number];

export type IntelligentMemorySource = {
  conversationId: string;
  branchId: string;
  messageId: string;
  historyRevision: number;
};

export type IntelligentMemorySourceView = IntelligentMemorySource & {
  title: string;
  roleRef: string;
  content: string;
  timestamp: string;
  position: number;
};

export type IntelligentMemoryOperation = {
  type: IntelligentMemoryOperationType;
  layer: IntelligentMemoryLayer | null;
  targetId: string | null;
  expectedRevision: number | null;
  oldContent: string | null;
  newContent: string | null;
  evidence: string | null;
  factKey: string | null;
  validFrom: string | null;
  validUntil: string | null;
  confidence: "high" | "medium" | "low";
  requiresConfirmation: boolean;
  nature: "fact" | "fiction" | "uncertain";
  targetLayer?: IntelligentMemoryLayer | null;
  relatedTargetId?: string | null;
  relatedExpectedRevision?: number | null;
};

export type IntelligentMemoryOrigin = "automatic" | "explicit";
export type IntelligentMemoryProposalState = "pending" | "applied" | "rejected";
export type IntelligentMemoryConflict = "new_fact" | "duplicate" | "correction" | "time_change" | "conflict";
export type IntelligentMemoryReason = "needs_confirmation" | "sensitive" | "explicit" | "ambiguous" | "duplicate"
  | "manual_priority" | "fiction_scope" | "unsupported_source" | "stale" | "no_action" | "accepted" | "rejected"
  | "auto_authorized" | "undone";

export type IntelligentMemoryProposal = {
  id: string;
  version: number;
  state: IntelligentMemoryProposalState;
  operation: IntelligentMemoryOperation;
  conflict: IntelligentMemoryConflict;
  reason: IntelligentMemoryReason;
  source: Omit<IntelligentMemorySourceView, "content">;
  origin: IntelligentMemoryOrigin;
  provider: string | null;
  model: string | null;
  taskId: string | null;
  independentCost: boolean;
  createdAt: string;
};

export type IntelligentMemoryCandidate = {
  id: string;
  layer: IntelligentMemoryLayer;
  revision: number;
  content: string;
  factKey: string | null;
  validFrom: string | null;
  validUntil: string | null;
  nature: "fact" | "fiction";
  confirmed: boolean;
  authorized: boolean;
  explicit: boolean;
};

export type IntelligentMemoryChange = {
  id: string;
  proposalId: string;
  layer: IntelligentMemoryLayer;
  targetId: string;
  revision: number;
  operation: IntelligentMemoryOperationType | "undo";
  conflict: IntelligentMemoryConflict;
  reason: IntelligentMemoryReason;
  oldContent: string | null;
  newContent: string | null;
  previousValidity: { from: string | null; until: string | null } | null;
  validity: { from: string | null; until: string | null } | null;
  source: Omit<IntelligentMemorySourceView, "content"> | null;
  provider: string | null;
  model: string | null;
  taskId: string | null;
  independentCost: boolean;
  confirmed: boolean;
  canUndo: boolean;
  createdAt: string;
};

export type IntelligentMemoryReceipt = {
  status: IntelligentMemoryProposalState | "no_action" | "clarification_required" | "undone";
  reason: IntelligentMemoryReason;
  proposal?: IntelligentMemoryProposal;
  change?: IntelligentMemoryChange;
};

export function isIntelligentMemoryLayer(value: unknown): value is IntelligentMemoryLayer {
  return value === "profile" || value === "role" || value === "conversation";
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const date = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
function containsControl(value: string) {
  return [...value].some(character => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13);
  });
}

export function isIntelligentMemoryId(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

export function isIntelligentMemoryRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && date.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

export function isIntelligentMemoryText(value: unknown, bytes = 512): value is string {
  return typeof value === "string" && value.trim().length > 0 && !containsControl(value)
    && new TextEncoder().encode(value).byteLength <= bytes;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseIntelligentMemorySource(value: unknown): IntelligentMemorySource | null {
  if (!object(value) || !isIntelligentMemoryId(value.conversationId) || !isIntelligentMemoryId(value.branchId)
    || !isIntelligentMemoryId(value.messageId) || !isIntelligentMemoryRevision(value.historyRevision)) return null;
  return { conversationId: value.conversationId, branchId: value.branchId,
    messageId: value.messageId, historyRevision: value.historyRevision };
}

function isOperationType(value: unknown): value is IntelligentMemoryOperationType {
  return typeof value === "string" && intelligentMemoryOperations.some(item => item === value);
}

export function isAuthorizationOnlyMemoryOperation(type: IntelligentMemoryOperationType): boolean {
  return type === "confirm" || type === "revoke" || type === "delete";
}

export function parseIntelligentMemoryOperation(value: unknown): IntelligentMemoryOperation | null {
  if (!object(value)) return null;
  const { type, confidence, nature } = value;
  const layer = value.layer ?? null;
  const targetId = value.targetId ?? null;
  const expectedRevision = value.expectedRevision ?? null;
  const oldContent = value.oldContent ?? null;
  const newContent = value.newContent ?? null;
  const evidence = value.evidence ?? null;
  const factKey = value.factKey ?? null;
  const validFrom = value.validFrom ?? null;
  const validUntil = value.validUntil ?? null;
  const targetLayer = value.targetLayer ?? null;
  const relatedTargetId = value.relatedTargetId ?? null;
  const relatedExpectedRevision = value.relatedExpectedRevision ?? null;
  const requiresConfirmation = value.requiresConfirmation ?? true;
  if (!isOperationType(type) || (layer !== null && !isIntelligentMemoryLayer(layer))
    || (targetId !== null && !isIntelligentMemoryId(targetId))
    || (expectedRevision !== null && !isIntelligentMemoryRevision(expectedRevision))
    || (oldContent !== null && !isIntelligentMemoryText(oldContent))
    || (newContent !== null && !isIntelligentMemoryText(newContent))
    || (evidence !== null && !isIntelligentMemoryText(evidence, 800))
    || (factKey !== null && !isIntelligentMemoryText(factKey, 120))
    || (validFrom !== null && !isIsoDate(validFrom)) || (validUntil !== null && !isIsoDate(validUntil))
    || (validFrom !== null && validUntil !== null && validFrom >= validUntil)
    || (targetLayer !== null && !isIntelligentMemoryLayer(targetLayer))
    || (relatedTargetId !== null && !isIntelligentMemoryId(relatedTargetId))
    || (relatedExpectedRevision !== null && !isIntelligentMemoryRevision(relatedExpectedRevision))
    || (confidence !== "high" && confidence !== "medium" && confidence !== "low")
    || (nature !== "fact" && nature !== "fiction" && nature !== "uncertain")
    || typeof requiresConfirmation !== "boolean") return null;
  const passive = type === "no_action" || type === "clarification_required";
  const needsTarget = !passive && type !== "create";
  if ((!passive && (!layer || !evidence)) || (needsTarget !== (targetId !== null && expectedRevision !== null))
    || ((targetId === null) !== (expectedRevision === null))
    || (["create", "update", "supersede", "merge"].some(item => item === type) && !newContent)
    || (isAuthorizationOnlyMemoryOperation(type) && (newContent !== null || validFrom !== null || validUntil !== null))
    || (type === "change_scope" ? targetLayer === null || targetLayer === layer : targetLayer !== null)
    || (type === "merge" ? relatedTargetId === null || relatedExpectedRevision === null || relatedTargetId === targetId
      : relatedTargetId !== null || relatedExpectedRevision !== null)) return null;
  return { type, layer, targetId, expectedRevision, oldContent, newContent, evidence, factKey, validFrom,
    validUntil, confidence, requiresConfirmation, nature, targetLayer, relatedTargetId, relatedExpectedRevision };
}
