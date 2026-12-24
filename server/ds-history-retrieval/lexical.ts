export type HistorySearchQuery = {
  phrase: string;
  anchors: string[];
  terms: string[];
  longTerms: string[];
  shortTerms: string[];
  requiredTerms?: readonly string[];
};

const maxQueryCharacters = 160;
const maxTerms = 16;
const cjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
const stopWords = new Set([
  "a", "an", "and", "are", "at", "can", "did", "do", "for", "had", "has", "have", "i", "in", "is", "it", "of",
  "on", "or", "our", "please", "the", "to", "use", "was", "we", "were", "what", "when", "where", "which", "with", "you",
]);
const contextPhrases = /我们之前|我們之前|我之前|你之前|前に決めた|以前決めた|之前|以前|先前|历史|歷史|之前で|前の|過去の|决定使用|決定使用|选用|選用|用的|会用|會用|什么|什麼|哪個|哪个|どれですか|何ですか|ですか|を使う|を使用|にした|でした|について|教えて|覚えて|记得|記得/gu;
// Script boundaries preserve short ASCII model/file terms embedded in CJK prose.
const words = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{M}\p{N}])+(?:[._@/#-](?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{M}\p{N}])+)*|\p{Extended_Pictographic}/gu;

export function normalizeHistoryText(value: string) {
  return value.normalize("NFKC").toLowerCase()
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/[\u201c\u201d]/gu, "\"")
    .replace(/\s+/gu, " ").trim();
}

export function normalizeHistoryDate(value: string) {
  if (!/^\d{4}[-/]\d{2}[-/]\d{2}$/u.test(value)) return null;
  const date = value.replaceAll("/", "-");
  const parsed = new Date(date + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function tokenize(text: string): string[] {
  return text.match(words) ?? [];
}

function evenlySpaced<T>(values: T[], count: number): T[] {
  if (values.length <= count) return values;
  if (count < 2) return values.slice(0, count);
  return Array.from({ length: count }, (_, index) => values[Math.round(index * (values.length - 1) / (count - 1))]);
}

function grams(characters: string[], length: number) {
  return Array.from({ length: Math.max(0, characters.length - length + 1) },
    (_, index) => characters.slice(index, index + length).join(""));
}

export function parseHistorySearchQuery(input: string): HistorySearchQuery {
  const phrase = normalizeHistoryText(Array.from(input).slice(0, maxQueryCharacters).join(""));
  const original = tokenize(phrase);
  const tokens = tokenize(phrase.replace(contextPhrases, " "));
  const useful = tokens.filter(token => !stopWords.has(token));
  const anchors = useful.length > 0 ? useful : original.length === 1 ? original : [];
  const primary = evenlySpaced([...new Set(anchors)], 9);
  const adjacent = primary.flatMap(token => {
    const characters = Array.from(token);
    if (!cjk.test(token) || characters.length < 3) return [];
    return evenlySpaced(grams(characters, 3), 4).concat(evenlySpaced(grams(characters, 2), 2));
  });
  const terms = [...new Set([...primary, ...evenlySpaced(adjacent, maxTerms - primary.length)])];
  const shortTerms = terms.filter(term => Array.from(term).length < 3);
  const longTerms = [...new Set([...(Array.from(phrase).length >= 3 ? [phrase] : []),
    ...terms.filter(term => Array.from(term).length >= 3)])];
  return { phrase, anchors: primary, terms, longTerms, shortTerms };
}

export function extractShortHistoryTerms(normalized: string) {
  const terms = new Set<string>();
  for (const token of tokenize(normalized)) {
    const characters = Array.from(token);
    if (cjk.test(token)) {
      for (let index = 0; index < characters.length; index++) {
        terms.add(characters[index]);
        if (index > 0) terms.add(characters[index - 1] + characters[index]);
      }
    } else if (characters.length <= 2 && /^[\p{L}\p{N}]+$/u.test(token)) {
      terms.add(token);
    }
  }
  return [...terms].join(" ");
}

export function matchingHistoryTerm(normalized: string, term: string) {
  if (Array.from(term).length >= 3 || cjk.test(term)) return normalized.includes(term);
  return tokenize(normalized).includes(term);
}
