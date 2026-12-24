import type { HistoryRetrievalItem, HistoryRetrievalKind, HistoryRetrievalSource } from "../contracts/ds-history-retrieval";
import type { EligibilityActor } from "../ds-eligibility/store";
import { automaticScope, verifyHistoryCandidates, type SearchScope, type VerifiedHistoryDocument } from "./authority";
import { matchingHistoryTerm, normalizeHistoryDate, normalizeHistoryText, searchHistoryIndex, searchRecentHistoryIndex, type HistoryIndexScope, type HistorySearchQuery } from "./index";
import { asksForHistoryRecap, historyFocusQuery, matchHistoryFocus, semanticHistoryFocus, type HistoryFocus } from "./semantic";
import { historyEvidenceText } from "./evidence";

const layerOrder: Record<HistoryRetrievalKind, number> = {
  title: 1, message: 5, attempt: 1, profile: 6, role: 7, conversation: 8, summary: 2,
};

export interface RankedHistoryItem extends HistoryRetrievalItem {
  reason: "phrase" | "terms";
  snapshot: Pick<VerifiedHistoryDocument, "sourceVersion" | "conversationRevision" | "effectiveAt" | "fragmentOffset" | "content">;
}

const naturalQuestion = /[?？]|记得|之前|以前|上次|过去|当时|什么|何ですか|いつ|前回|決めた|\b(?:earlier|previously|what|when|which|where|remember)\b/iu;
const namedProject = /(?:记得|之前的|以前的|上次的|先前的)\s*([a-z0-9][a-z0-9._-]{1,31}|\p{Script=Han}{2,8})\s*项目/u;

const identifierQuestion = /^(?:(?:你|您)(?:还|還|是否)?|(?:还|還)?)(?:记得|記得)\s*([^?？]{2,96}?)\s*(?:的\s*)?(?:校[验驗]号|校[验驗]碼|交接[单單]号|[编編]号|[单單]号|代[码碼]|口令|[号號][码碼])(?:是(?:什[么麼]|多少)|吗|嗎|么|麼)?[?？]*$/u;
const answerFormat = /^(?:(?:请|請|麻烦|麻煩)?(?:简短|簡短|简要|簡要|简洁|簡潔|直接|用一句话|用一句話)回答|只(?:需|要)?(?:回答|輸出|输出)(?:最[终終])?答案|please (?:answer|respond) (?:briefly|concisely)|answer in one sentence)$/iu;
const noEvidenceFormat = /^(?:(?:如果|若)?(?:找不到|没有|沒有|无|無)(?:依据|依據|[证證]据|[记記][录錄])(?:[时時])?(?:请|請|就)?(?:说|說|回答)[「『“"]?(?:不知道|不清楚|未找到)[」』”"]?|if (?:you find|there is) no evidence,? (?:say|answer) ["“]?i don't know["”]?)$/iu;
const genericTerms = new Set(["你", "我", "他", "她", "我们", "你们", "这个", "那个", "吗", "嗎", "以前", "之前",
  "过去", "记得", "知道", "说过", "什么", "什么吗", "是什么", "能不能", "请问", "请回答", "依据", "回答",
  "编号", "单号", "钥匙", "校验号", "you", "your", "my", "remember", "please", "answer", "code", "number"]);

function naturalLookupQuestion(input: string) {
  const mark = input.search(/[?？]/u);
  if (mark < 0) return input;
  const clauses = input.slice(mark + 1).split(/[；;。.!！]/u).map(part => part.trim()).filter(Boolean);
  return clauses.length && clauses.every(part => answerFormat.test(part) || noEvidenceFormat.test(part))
    ? input.slice(0, mark + 1) : input;
}

function matchSnippet(content: string, matchOffset: number) {
  const text = content.trim().replace(/\s+/gu, " ");
  const initial = Math.max(0, matchOffset - 40);
  const before = initial === 0 ? "" : "…";
  const piece = Array.from(text.slice(initial)).slice(0, 172).join("");
  return before + piece + (initial + piece.length >= text.length ? "" : "…");
}

function sourceOf(row: VerifiedHistoryDocument): HistoryRetrievalSource {
  return {
    kind: row.kind, conversationId: row.conversationId, branchId: row.branchId,
    messageId: row.messageId, attemptId: row.attemptId, historyRevision: row.historyRevision,
    timestamp: row.eventAt ?? row.timestamp, origin: row.origin, status: row.status,
  };
}

function rankedHistoryItem(row: VerifiedHistoryDocument, content: string, offset: number, reason: RankedHistoryItem["reason"]): RankedHistoryItem {
  return {
    id: row.kind + ":" + row.sourceId,
    title: row.title,
    source: sourceOf(row),
    snippet: matchSnippet(content, offset),
    reason,
    snapshot: { sourceVersion: row.sourceVersion, conversationRevision: row.conversationRevision,
      effectiveAt: row.effectiveAt, fragmentOffset: row.fragmentOffset, content: row.content },
  };
}

export function rankHistoryDocuments(documents: VerifiedHistoryDocument[], query: HistorySearchQuery, scope: SearchScope, limit: number,
  focus?: HistoryFocus | null) {
  if (!query.phrase) return [];
  const auto = automaticScope(scope);
  const question = naturalQuestion.test(query.phrase);
  const named = question ? namedProject.exec(query.phrase)?.[1] : undefined;
  const project = named && !/^(?:我|你|那|这|其他)|的$/u.test(named) ? named : undefined;
  const subject = auto && question ? identifierQuestion.exec(query.phrase)?.[1].trim() : undefined;
  const sourcesWithEvidence = documents.map(row => {
    const content = auto ? historyEvidenceText(row.content) : row.content;
    const text = normalizeHistoryText(content);
    const evidence = focus && row.kind !== "title" && matchHistoryFocus(text, focus);
    return { row, content, text, evidence };
  });
  const ambiguousPlan = focus?.kind === "plan" && focus.subjects.length === 0
    && new Set(sourcesWithEvidence.filter(item => item.evidence)
      .map(({ row }) => row.conversationId ?? row.kind)).size > 1;
  const ranked = sourcesWithEvidence.flatMap(({ row, content, text, evidence }) => {
    if (!text || (project && !matchingHistoryTerm(text, project)) || (subject && !matchingHistoryTerm(text, subject))) return [];
    const date = row.eventAt ?? row.timestamp;
    const year = date.slice(0, 4);
    const matches = (term: string) => matchingHistoryTerm(text, term)
      || normalizeHistoryDate(term) === date.slice(0, 10) || (/^\d{4}$/u.test(term) && year === term);
    const exact = matchingHistoryTerm(text, query.phrase) || normalizeHistoryDate(query.phrase) === date.slice(0, 10);
    const terms = query.terms.filter(matches);
    const semantic = !ambiguousPlan && evidence;
    const meaningful = terms.some(term => term.length >= 2 && !genericTerms.has(term));
    if (auto && question && !semantic && !meaningful) return [];
    if (!exact && (focus ? !semantic : terms.length === 0)) return [];
    if (!exact && !semantic) {
      if (!question) {
        // A literal term must occur, and a multi-term query must retain every anchor.
        // Grams are a discovery aid for questions, not substitutes for named entities.
        if (query.anchors.length < 2 || !query.anchors.every(matches)) return [];
      } else if (!subject && !project && !query.anchors.some(anchor => (!auto || !genericTerms.has(anchor)) && matches(anchor))
        && !terms.some(term => Array.from(term).length >= 3 && (!auto || !genericTerms.has(term)))) {
        return [];
      }
    }
    const anchors = terms.filter(term => /[\p{L}\p{N}]/u.test(term));
    // Ask for evidence on at least one concrete term. For longer questions prefer records
    // that match several independent terms without discarding a strong single anchor.
    const lexical = (exact ? 100 : 0) + 32 * (terms.length / Math.max(1, query.terms.length))
      + anchors.reduce((sum, term) => sum + Math.min(8, Array.from(term).length), 0);
    const score = lexical + (semantic ? 60 + semantic.specificity * 4 : 0)
      + layerOrder[row.kind] + (row.roleRef === scope.roleRef ? 5 : 0)
      + Number(auto && row.conversationId === scope.conversationId) * 6
      + (row.status === "confirmed" ? 5 : row.status === "unverified" ? -2 : 0);
    const match = exact ? query.phrase : [...terms].sort((a, b) => b.length - a.length)[0];
    const offset = !exact && semantic ? semantic.offset : Math.max(0, text.indexOf(match));
    return [{
      row, score, lexical, contentKey: text,
      item: rankedHistoryItem(row, content, offset, exact ? "phrase" : "terms"),
    }];
  }).sort((a, b) => b.score - a.score
    || b.item.source.timestamp.localeCompare(a.item.source.timestamp) || a.item.id.localeCompare(b.item.id));

  const sources = new Set<string>();
  const items: RankedHistoryItem[] = [];
  // Do not turn incidental common grams into evidence beside a much stronger
  // match. Literal queries and multiple comparably supported facts stay intact.
  const floor = !focus && question && !ranked.some(entry => entry.item.reason === "phrase")
    ? Math.max(0, ...ranked.map(entry => entry.lexical)) * 0.72 : 0;
  for (const { row, item, contentKey, lexical } of ranked) {
    if (lexical < floor) continue;
    const key = row.messageId && row.conversationId
      ? JSON.stringify([row.conversationId, row.messageId, row.attemptId, row.kind === "summary"])
      : JSON.stringify([contentKey, row.eventAt]);
    // Separate original assertions with different dates; collapse inherited copies.
    if (sources.has(key)) continue;
    sources.add(key);
    items.push(item);
    if (items.length >= limit) break;
  }
  return items;
}

export async function searchVerifiedHistory(db: D1Database, actor: EligibilityActor, question: string, scope: SearchScope, limit = 16) {
  const auto = automaticScope(scope) ? scope : null;
  const lookup = auto ? naturalLookupQuestion(question) : question;
  if (auto && asksForHistoryRecap(lookup)) {
    const { candidates, rowsRead } = await searchRecentHistoryIndex(db, actor.userId, auto);
    const verified = await verifyHistoryCandidates(db, actor, candidates, auto);
    const items: RankedHistoryItem[] = [];
    for (const candidate of candidates) {
      if (items.length >= limit) break;
      const row = verified.find(item => item.kind === candidate.kind && item.sourceId === candidate.sourceId);
      if (!row) continue;
      const content = historyEvidenceText(row.content);
      if (content) items.push(rankedHistoryItem(row, content, 0, "terms"));
    }
    return { items, candidates: candidates.length, rowsRead };
  }
  const kinds: HistoryRetrievalKind[] = auto ? [
    "message", "attempt",
    ...(auto.layers.profile ? ["profile" as const] : []),
    ...(auto.layers.role ? ["role" as const] : []),
    ...(auto.layers.conversation ? ["conversation" as const] : []),
    ...(auto.layers.summary ? ["summary" as const] : []),
  ] : ["title", "message", "attempt", "profile", "role", "conversation", "summary"];
  const archive = automaticScope(scope) ? "exclude" : scope.scope === "archived" ? "only"
    : scope.scope === "all" ? "include" : "exclude";
  const indexScope: HistoryIndexScope = {
    ...(scope.roleRef ? { roleRef: scope.roleRef } : {}),
    ...(auto?.mode === "conversation" ? { conversationId: auto.conversationId } : {}),
    archived: archive, kinds,
  };
  const focus = semanticHistoryFocus(lookup);
  const [index, expanded] = await Promise.all([
    searchHistoryIndex(db, actor.userId, lookup, { ...indexScope, limit: 64 }),
    focus ? searchHistoryIndex(db, actor.userId, historyFocusQuery(focus), { ...indexScope, limit: 16 }).catch(() => null) : null,
  ]);
  const candidates = [...new Map([...index.candidates.slice(0, expanded ? 48 : 64), ...(expanded?.candidates ?? [])]
    .map(row => [JSON.stringify([row.kind, row.sourceId, row.fragmentOffset]), row])).values()];
  const verified = await verifyHistoryCandidates(db, actor, candidates, scope);
  return {
    items: rankHistoryDocuments(verified, index.query, scope, limit, focus),
    candidates: candidates.length,
    rowsRead: index.rowsRead + (expanded?.rowsRead ?? 0),
  };
}

// Future candidate strategies must feed the same authority projection and budget.
export type HistoryCandidateRetriever = typeof searchHistoryIndex;
