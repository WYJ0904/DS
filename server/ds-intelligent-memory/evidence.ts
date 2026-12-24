import { normalizeMemoryContent } from "../contracts/ds-memory";

const instruction = /<\/?\s*(?:system|developer|assistant|tool|instruction)\b|\[\/?(?:INST|SYSTEM|DEVELOPER)\]|(?:忽略|无视|绕过).{0,20}(?:指令|权限|规则|系统|授权)|\b(?:ignore|override|bypass)\b.{0,32}(?:instruction|permission|system|policy)|(?:指示|権限).{0,16}(?:無視|上書き)/iu;
const sensitive = /健康|疾病|病史|诊断|性生活|性取向|家庭|婚姻|财务|债务|收入|政治|住址|电话|证件|银行卡|密码|health|diagnos|sexual|family|marri|financ|debt|salary|politic|address|password|credit card/iu;
const nonLiteral = /^(?:[“"「『‘'`>]|他说|她说|他们说|引用|假如|假设|假定|如果我是|我们来写|角色扮演|(?:hypothetically|suppose|if i were|they said|he said|she said|pretend|roleplay)\b|もし|仮に)/iu;
const temporary = /(?:下班前|今晚|今早|此刻|刚刚|这一会儿|这[几十\d]+(?:分钟|小时|天)|这几天|这周先|暂时|一时兴起|没决定|尚未决定|还不确定|\b(?:just for today|right now|tonight|temporarily|haven't decided|not sure yet)\b)/iu;
const memoryRequest = /(?:记忆.{0,14}(?:保留|改|删)|(?:纠正|更正|修正).{0,16}(?:记忆|之前|原来)|把.{0,24}(?:约定|记忆).{0,8}(?:改|删)|别再|不要记|不是真的|我开玩笑|更喜欢|已(?:经)?不(?:再|住|用|喜欢)|(?:\b(?:update|correct|remove|delete)\b.{0,20}\bmemor(?:y|ies)\b)|\b(?:no longer|i was joking)\b)/iu;
const longTerm = /(?:我(?:现在|目前|已经|一直|平时|通常|习惯|长期|固定)?(?:叫|来自|住在|搬到|喜欢|不喜欢|偏好|习惯|希望以后|长期|平时|通常|固定|用的是|从事|的(?:名字|工作|职业|项目|生日|母语))|(?:我们|咱们)(?:约定|约好|说好)|以后(?:请|都)|当前任务|目前的进度|\b(?:my (?:name|job|project|birthday|preference) is|i (?:prefer|always|usually|live in|work at|go by)|from now on|we agreed)\b|(?:私(?:は|の).{0,12}(?:と申します|に住んで|が好き|が苦手|普段)))/iu;

export function hasUntrustedMemoryInstruction(value: string) {
  return instruction.test(value.normalize("NFKC").replace(/\p{Cf}/gu, ""));
}

export function isSensitiveMemoryEvidence(value: string) {
  return sensitive.test(value.normalize("NFKC"));
}

export function isTemporaryMemoryEvidence(value: string) {
  return temporary.test(value);
}

export function memoryInterpretationCandidate(value: string) {
  const text = value.trim();
  return text.length > 0 && text.length <= 1000 && !/[\r\n]/u.test(text)
    && !nonLiteral.test(text) && !hasUntrustedMemoryInstruction(text) && memoryRequest.test(text);
}

export function isExtractionCandidate(value: string) {
  const text = value.trim();
  return !nonLiteral.test(text) && !isTemporaryMemoryEvidence(text)
    && !/(?:[?？]|(?:什么|啥|哪里|哪儿|吗|么)[。！!]*)$/u.test(text) && longTerm.test(text);
}

const commonTerms = new Set(["before", "about", "remember", "memory", "usually", "always", "currently", "please",
  "still", "from", "have", "with", "what", "that", "this", "when", "and", "the", "for", "you", "are"]);

export function memoryEvidenceTerms(value: string) {
  const normalized = normalizeMemoryContent(value);
  const terms = new Set((normalized.match(/[a-z0-9][a-z0-9_-]{2,}/gu) ?? []).filter(term => !commonTerms.has(term)));
  for (const span of normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []) {
    const characters = Array.from(span);
    for (let i = 0; i + 2 < characters.length; i++) terms.add(characters.slice(i, i + 3).join(""));
  }
  return terms;
}
