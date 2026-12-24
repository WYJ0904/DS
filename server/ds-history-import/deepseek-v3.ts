import { DeepSeekImportError } from "./errors";

export const deepSeekV3Limits = {
  sessions: 256,
  archiveSessions: 1000,
  messagesPerSession: 5_000,
  totalMessages: 20_000,
  fragmentsPerMessage: 256,
  totalFragments: 50_000,
  itemsPerFragment: 512,
  totalFragmentItems: 100_000,
  textCodeUnits: 1_048_576,
  sessionIdCodeUnits: 256,
  timestampCodeUnits: 128,
} as const;

const messageRoles = ["USER", "ASSISTANT"] as const;
const messageStatuses = ["WIP", "FINISHED", "CONTENT_FILTER", "FAILED", "INCOMPLETE",
  "CONTEXT_LENGTH_EXCEEDED", "TIMEOUT"] as const;
const toolStatuses = ["WIP", "FINISHED", "FAILED"] as const;
const tipStyles = ["INFO", "WARNING", "CAUTION"] as const;
const fragmentTypes = new Set(["REQUEST", "RESPONSE", "TEMPLATE_RESPONSE", "THINK", "TIP", "CONTENT_RISK",
  "PARTIAL_FILE_READ", "TOOL_SEARCH", "TOOL_OPEN", "TOOL_FIND", "READ_LINK", "FILE", "TOOL_IMAGE_SEARCH"]);

type ArchiveObject = Record<string, unknown>;

export interface DeepSeekV3Fragment {
  type: string | null;
  status: "recognized" | "unknown" | "degraded";
  /** Original untrusted JSON. A recognized shape does not make URLs or paths safe to use. */
  raw: unknown;
}

export interface DeepSeekV3Message {
  id: number;
  parentId: number | null;
  sourceOrder: number;
  role: typeof messageRoles[number];
  status: typeof messageStatuses[number];
  thinkingEnabled: boolean | null;
  searchEnabled: boolean | null;
  accumulatedTokenUsage: number | null;
  insertedAt: string;
  fragments: DeepSeekV3Fragment[];
}

interface SessionMetadata {
  id: string;
  title: string | null;
  pinned?: boolean;
  insertedAt: string;
  updatedAt: string;
}

export interface DeepSeekV3IndexEntry extends SessionMetadata {
  messageCount: number | null;
}

export interface DeepSeekV3Session extends SessionMetadata {
  currentMessageId: number;
  /** Only set when a v3 archive omitted its current selection. */
  currentMessageFallback?: true;
  currentPath: number[];
  messages: DeepSeekV3Message[];
}

export interface DeepSeekV3Archive {
  version: 3;
  index: DeepSeekV3IndexEntry[];
  sessions: DeepSeekV3Session[];
  indexCountMismatches: { sessionId: string; declared: number; actual: number }[];
}

interface ParseBudget {
  messages: number;
  fragments: number;
  fragmentItems: number;
}

function invalid(): never {
  throw new DeepSeekImportError("INVALID_DEEPSEEK_ARCHIVE");
}

function enforceLimit(amount: number, maximum: number) {
  if (amount > maximum) throw new DeepSeekImportError("DEEPSEEK_EXPORT_TOO_LARGE");
}

function isObject(value: unknown): value is ArchiveObject {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function object(value: unknown): ArchiveObject {
  return isObject(value) ? value : invalid();
}

function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value)) invalid();
  enforceLimit(value.length, limit);
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) invalid();
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string") invalid();
  enforceLimit(value.length, deepSeekV3Limits.textCodeUnits);
  return value;
}

function boolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalid();
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : invalid();
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T {
  if (typeof value !== "string" || !options.includes(value as T)) invalid();
  return value as T;
}

function nullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}

function missingOrNull<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === undefined ? null : nullable(value, read);
}

function utcTime(value: unknown) {
  const original = text(value);
  enforceLimit(original.length, deepSeekV3Limits.timestampCodeUnits);
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/u.exec(original);
  if (!match) invalid();
  const milliseconds = match[1] + "." + (match[2] ?? "").padEnd(3, "0").slice(0, 3) + "Z";
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== milliseconds) invalid();
  return original;
}

function sessionMetadata(item: ArchiveObject, index?: DeepSeekV3IndexEntry): SessionMetadata {
  const id = text(item.id);
  enforceLimit(id.length, deepSeekV3Limits.sessionIdCodeUnits);
  if (!id || id === "." || id === ".." || /[/\\:]/u.test(id) ||
    [...id].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) invalid();
  return {
    id,
    title: index && item.title === undefined ? index.title : nullable(item.title, text),
    ...(item.pinned !== undefined ? { pinned: boolean(item.pinned) }
      : index?.pinned !== undefined ? { pinned: index.pinned } : {}),
    insertedAt: utcTime(item.inserted_at),
    updatedAt: index && item.updated_at === undefined ? index.updatedAt : utcTime(item.updated_at),
  };
}

function indexEntry(value: unknown, archive: boolean): DeepSeekV3IndexEntry {
  const item = object(value);
  const metadata = sessionMetadata(archive && item.title === undefined ? { ...item, title: null } : item);
  if (Object.hasOwn(item, "export_path") &&
    text(item.export_path).normalize("NFC") !== deepSeekSessionPath(metadata.id).normalize("NFC")) invalid();
  return { ...metadata, messageCount: archive ? missingOrNull(item.message_count, count) : count(item.message_count) };
}

export function deepSeekSessionPath(id: string) {
  return `chat_sessions/${id}.json`;
}

export function parseDeepSeekV3Manifest(value: unknown): 3 {
  const version = count(object(value).export_format_version);
  if (version !== 3) throw new DeepSeekImportError("UNSUPPORTED_DEEPSEEK_EXPORT");
  return version;
}

export function parseDeepSeekV3Index(value: unknown, archive = true) {
  const limit = archive ? deepSeekV3Limits.archiveSessions : deepSeekV3Limits.sessions;
  const entries = list(value, limit).map(value => indexEntry(value, archive));
  const ids = new Set(entries.map(entry => entry.id.normalize("NFC").toLowerCase()));
  if (entries.length !== ids.size) invalid();
  return entries;
}

function fragmentItems(value: unknown, budget: ParseBudget) {
  const items = list(value, deepSeekV3Limits.itemsPerFragment);
  budget.fragmentItems += items.length;
  enforceLimit(budget.fragmentItems, deepSeekV3Limits.totalFragmentItems);
  return items;
}

function checkToolMetadata(item: ArchiveObject, archive: boolean) {
  for (const key of ["stage_id", "group_id"]) {
    if (Object.hasOwn(item, key) && (!archive || item[key] !== null)) count(item[key]);
  }
}

function checkSearchResult(value: unknown, images: boolean, archive: boolean) {
  const item = object(value);
  text(images ? item.source_page_url : item.url);
  const field = archive ? missingOrNull : nullable;
  if (archive) {
    field(item.title, text);
    field(item.snippet, text);
  } else {
    text(item.title);
    text(item.snippet);
  }
  field(item.published_at, utcTime);
  field(item.site_name, text);
  if (!images && Object.hasOwn(item, "site_icon")) nullable(item.site_icon, text);
}

function checkFile(value: unknown, archive: boolean) {
  const item = object(value);
  text(item.id);
  text(item.file_name);
  const field = archive ? missingOrNull : nullable;
  if (!archive || item.file_size !== undefined) count(item.file_size);
  field(item.token_usage, count);
  if (!archive || item.inserted_at !== undefined) utcTime(item.inserted_at);
  nullable(item.export_path, text);
  boolean(item.is_image);
  field(item.width, count);
  field(item.height, count);
}

function checkFragment(item: ArchiveObject, type: string, budget: ParseBudget, archive: boolean) {
  switch (type) {
    case "REQUEST":
    case "RESPONSE":
    case "TEMPLATE_RESPONSE":
      text(item.content);
      return;
    case "THINK":
      text(item.content);
      if (archive) missingOrNull(item.elapsed_secs, number);
      else nullable(item.elapsed_secs, number);
      return;
    case "TIP":
    case "CONTENT_RISK":
      text(item.content);
      if (!archive || item.style !== undefined) oneOf(item.style, tipStyles);
      return;
    case "PARTIAL_FILE_READ": {
      const ratio = number(item.ratio);
      if (ratio < 0 || ratio > 100) invalid();
      return;
    }
    case "FILE":
      for (const file of fragmentItems(item.files, budget)) checkFile(file, archive);
      return;
    case "READ_LINK":
      for (const value of fragmentItems(item.results, budget)) {
        const result = object(value);
        if (archive) missingOrNull(result.signature, text);
        else text(result.signature);
        if (Object.hasOwn(result, "url")) {
          if (archive) nullable(result.url, text);
          else text(result.url);
        }
        if (Object.hasOwn(result, "title")) nullable(result.title, text);
      }
      return;
    case "TOOL_SEARCH":
      for (const query of fragmentItems(item.queries, budget)) text(query);
      for (const result of fragmentItems(item.results, budget)) checkSearchResult(result, false, archive);
      if (Object.hasOwn(item, "status")) oneOf(item.status, toolStatuses);
      checkToolMetadata(item, archive);
      return;
    case "TOOL_OPEN":
      oneOf(item.status, toolStatuses);
      nullable(item.url, text);
      if (archive) missingOrNull(item.title, text);
      else nullable(item.title, text);
      if (Object.hasOwn(item, "snippet")) nullable(item.snippet, text);
      if (Object.hasOwn(item, "site_name")) nullable(item.site_name, text);
      if (archive) missingOrNull(item.published_at, utcTime);
      else nullable(item.published_at, utcTime);
      checkToolMetadata(item, archive);
      return;
    case "TOOL_FIND":
      oneOf(item.status, ["WIP", "FINISHED", "NO_RESULT", "FAILED"]);
      if (Object.hasOwn(item, "pattern")) text(item.pattern);
      checkToolMetadata(item, archive);
      return;
    case "TOOL_IMAGE_SEARCH":
      oneOf(item.status, toolStatuses);
      if (Object.hasOwn(item, "image_indexes")) {
        for (const index of fragmentItems(item.image_indexes, budget)) count(index);
      }
      for (const result of fragmentItems(item.results, budget)) checkSearchResult(result, true, archive);
      checkToolMetadata(item, archive);
      return;
  }
  invalid();
}

function fragment(raw: unknown, budget: ParseBudget, archive: boolean): DeepSeekV3Fragment {
  if (!isObject(raw) || typeof raw.type !== "string" || !raw.type || raw.type.length > 128) {
    return { type: null, status: "degraded", raw };
  }
  const type = raw.type;
  if (!fragmentTypes.has(type)) return { type, status: "unknown", raw };
  try {
    checkFragment(raw, type, budget, archive);
    return { type, status: "recognized", raw };
  } catch (error) {
    if (!(error instanceof DeepSeekImportError) || error.code !== "INVALID_DEEPSEEK_ARCHIVE") throw error;
    return { type, status: "degraded", raw };
  }
}

function message(value: unknown, sourceOrder: number, budget: ParseBudget, archive: boolean): DeepSeekV3Message {
  const item = object(value);
  const fragments = list(item.fragments, deepSeekV3Limits.fragmentsPerMessage);
  budget.fragments += fragments.length;
  enforceLimit(budget.fragments, deepSeekV3Limits.totalFragments);
  return {
    id: count(item.id),
    parentId: nullable(item.parent_id, count),
    sourceOrder,
    role: oneOf(item.role, messageRoles),
    status: oneOf(item.status, messageStatuses),
    thinkingEnabled: archive ? missingOrNull(item.thinking_enabled, boolean) : boolean(item.thinking_enabled),
    searchEnabled: archive ? missingOrNull(item.search_enabled, boolean) : boolean(item.search_enabled),
    accumulatedTokenUsage: archive ? missingOrNull(item.accumulated_token_usage, count) : count(item.accumulated_token_usage),
    insertedAt: utcTime(item.inserted_at),
    fragments: fragments.map(value => fragment(value, budget, archive)),
  };
}

function currentBranch(messages: readonly DeepSeekV3Message[], currentMessageId: number) {
  if (!messages.length) return [];
  const seen = new Map<number, DeepSeekV3Message>();
  for (const item of messages) {
    if (seen.has(item.id)) invalid();
    // Editing the first prompt can produce multiple USER roots.
    if (item.parentId === null) {
      if (item.role !== "USER") invalid();
    } else {
      const parent = seen.get(item.parentId);
      if (!parent || parent.role === item.role) invalid();
    }
    seen.set(item.id, item);
  }

  const path: number[] = [];
  for (let id: number | null = currentMessageId; id !== null;) {
    const item = seen.get(id);
    if (!item) invalid();
    path.push(id);
    id = item.parentId;
  }
  return path.reverse();
}

function parseSession(value: unknown, budget: ParseBudget, index?: DeepSeekV3IndexEntry): DeepSeekV3Session {
  const item = object(value);
  const metadata = sessionMetadata(item, index);
  if (index && index.id !== metadata.id) invalid();
  const rawMessages = list(item.messages, deepSeekV3Limits.messagesPerSession);
  budget.messages += rawMessages.length;
  enforceLimit(budget.messages, deepSeekV3Limits.totalMessages);
  const messages = rawMessages.map((value, sourceOrder) => message(value, sourceOrder, budget, Boolean(index)))
    .sort((left, right) => left.id - right.id);
  const declaredCurrent = index ? missingOrNull(item.current_message_id, count) : count(item.current_message_id);
  const currentMessageId = declaredCurrent ?? messages.at(-1)?.id ?? 0;
  return {
    ...metadata, currentMessageId, messages, currentPath: currentBranch(messages, currentMessageId),
    ...(declaredCurrent === null ? { currentMessageFallback: true } : {}),
  };
}

/** Parse the documented session JSON entry from a v3 archive, without making any writes. */
export function parseDeepSeekV3Session(value: unknown, index?: DeepSeekV3IndexEntry): DeepSeekV3Session {
  return parseSession(value, { messages: 0, fragments: 0, fragmentItems: 0 }, index);
}

/** Validate decoded manifest and session JSON after the archive's byte limits are enforced. */
export function parseDeepSeekV3(manifest: unknown, index: unknown, sessions: ReadonlyMap<string, unknown>): DeepSeekV3Archive {
  const version = parseDeepSeekV3Manifest(manifest);
  enforceLimit(sessions.size, deepSeekV3Limits.sessions);
  const entries = parseDeepSeekV3Index(index, false);
  if (entries.length !== sessions.size) invalid();

  const budget: ParseBudget = { messages: 0, fragments: 0, fragmentItems: 0 };
  const indexCountMismatches: DeepSeekV3Archive["indexCountMismatches"] = [];
  const parsed = entries.map(entry => {
    if (!sessions.has(entry.id)) invalid();
    const session = parseSession(sessions.get(entry.id), budget);
    if (session.id !== entry.id) invalid();
    if (entry.messageCount !== null && session.messages.length !== entry.messageCount) {
      indexCountMismatches.push({ sessionId: entry.id, declared: entry.messageCount, actual: session.messages.length });
    }
    return session;
  });
  return { version, index: entries, sessions: parsed, indexCountMismatches };
}
