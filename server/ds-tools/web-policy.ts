import { languageCorrection } from "../ds-chat/answer-language";
import type { ChatWebMode } from "../contracts/ds-tools";
import { promptWebUrls, providerWebUrl } from "../ds-chat/web-metadata";
import { genericNewsSearchTopic, historyBridge, requestedWebSourceLanguage, requiresPublicVerification, searchFacet, searchFollowup,
  searchOfficialTerms, searchPolicySpelling, webSearchOptedOut as explicitlyDeclinesSearch } from "./search-followup";
import type { SemanticSearchInput } from "./search-quality";

type EnabledWebMode = Exclude<ChatWebMode, "off">;
export type UnifiedSearchWindow = { readonly from: string; readonly through: string; readonly timeZone: string };
export type UnifiedWebSearch = {
  readonly operation: "search";
  readonly query: string;
  readonly topic?: string;
  readonly timeHint?: string;
  readonly count?: number;
  readonly needContent?: boolean;
  readonly verifyContent?: boolean;
  readonly originalQuestion?: string;
  readonly refinementQuery?: string;
  readonly window?: UnifiedSearchWindow;
};
export type UnifiedWebRequest = UnifiedWebSearch | { readonly operation: "read"; readonly url: string };

export type UnifiedSearchSubject = { readonly topic: string; readonly timeHint?: string; readonly amendments?: readonly string[]; readonly sourceLanguage?: string; readonly region?: string; readonly category?: string; readonly timeZone?: string };
export type PriorUnifiedSearchTurn = { readonly question: unknown; readonly searchTopic?: string; readonly searchTimeHint?: string; readonly searchSubject?: UnifiedSearchSubject };
type SearchOptions = { readonly localDate: string; readonly timeZone: string; readonly previousSubject?: UnifiedSearchSubject;
  readonly previousTopic?: string; readonly previousTimeHint?: string };
export const unifiedSearchDefaultCount = 10;
export const unifiedSearchMaximumCount = 50;
export const unifiedSearchContextDepth = 16;
const maxRequestedReadUrls = 12;

export interface UnifiedWebPlan {
  readonly mode: EnabledWebMode;
  readonly requests: readonly UnifiedWebRequest[];
  readonly allowRefinement?: boolean;
  readonly semantic?: SemanticSearchInput;
}

const topicalSwitch = /^(?:[\p{L}\p{N} ]{1,30}(?:呢|はどう(?:ですか)?|は？|은요|는요)|(?:what|how) about [\p{L}\p{N} .'-]{1,40}|(?:et|und|y) [\p{L}\p{N} .'-]{1,35})[?？。！!]?$/iu;
const internationalCurrent = /오늘|어제|최신|뉴스|검색해|actualité|nouvelles aujourd'hui|derzeit|aktuelle[nr]?|nachrichten|noticias|últim[oa]s?|hoy|обновлени|сегодня|новости|أخبار|اليوم|الأحدث|समाचार|आज/iu;

const urlLike = /[a-z][a-z\d+.-]*:\/\/[^\s<>"\x60]+/giu;

const credentialLabel = /(?:authorization|password|passphrase|passwd|access[ _-]*token|refresh[ _-]*token|token|api[ _-]*key|client[ _-]*secret|密码|口令|令牌|密钥)\s*[:=：]\s*[^\s,，;；]{3,}/iu;
const credentialShape = /(?:\b(?:bearer|basic)\s+[a-z\d+_./-]{6,}|\b(?:sk-(?:proj-)?|gh[opusr]_|github_pat_|xox[baprs]-)[a-z\d_-]{6,}|\beyJ[a-z\d_-]{7,}\.[a-z\d_-]{6,}\.[a-z\d_-]{6,}|(?:__Host-ds-session|set-cookie)\s*[:=])/iu;
const internalHost = /(?:\blocalhost\b|\b[a-z\d][a-z\d.-]*\.(?:local|localdomain|internal|intranet|lan|corp|home\.arpa)(?=[\s/:#?.,;，。]|$)|\[?(?:fc|fd|fe80)[a-f\d]{0,2}:|(?:^|[^a-f\d:])::1(?:\]|[^a-f\d:]|$))/iu;

function decoded(value: string) {
  let next = value.normalize("NFKC");
  for (let pass = 0; pass < 3; pass++) {
    // An unrelated literal "%" must not hide encoded credentials/URLs
    // elsewhere in the same prompt.
    const expanded = next.replace(/(?:%[a-f\d]{2})+/giu, escapes => {
      try { return decodeURIComponent(escapes); } catch { return escapes; }
    }).normalize("NFKC");
    if (expanded === next) break;
    next = expanded;
  }
  return next;
}

export function privateUnifiedWebInput(text: string, blockedValues: readonly string[] = []) {
  const normalized = decoded(text);
  if (blockedValues.some(value => value.length >= 8 && (text.includes(value) || normalized.includes(value)))
    || credentialLabel.test(searchPolicySpelling(normalized)) || credentialShape.test(normalized) || internalHost.test(normalized)) return true;
  for (const match of normalized.matchAll(/(?<![\da-z])(?:\d{1,3}\.){3}\d{1,3}(?![\da-z])/giu)) {
    const [a, b, c, d] = match[0].split(".").map(Number);
    if (d > 255 || c > 255 || b > 255 || a > 255) continue;
    if (a === 0 || a === 10 || a === 127 || a >= 224 || a === 100 && b >= 64 && b <= 127
      || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168
      || a === 198 && (b === 18 || b === 19)) return true;
  }
  return false;
}

const explicitSearch = /联网|上网查|搜[索寻]|搜一下|搜一搜|继续查|查(?:一下|一查|找|询|阅|(?:公[开開]|官方)(?:[资資]料|文件|[记記][录錄]|文[档檔]|来源))|检索|找(?:一下|一找)|検索(?:して|し直して)|調べ(?:て|直して)|검색(?:해|하| 부탁)|(?:^|\b)(?:search|look\s+up|google|browse|find\s+sources|check\s+online|consult\s+(?:the\s+)?(?:official\s+)?(?:docs|documentation)|cherche[rz]?|busca(?:r)?|suche[n]?)(?:\b|$)/iu;
const searchAlongsideLink = /(?:^|[，,。；;\n]|并且?|同时|然后|\band\s+)\s*(?:请|帮我|please\s+)?\s*(?:联网|上网查|搜索|检索|查找|\b(?:search|look\s+up|browse|check\s+online)\b)/iu;
const externalClauseBoundary = /(?:[,，]\s*(?:并|同时|另外|然后|再)?\s*|(?:并|同时|另外|然后|再)\s*|\s+and\s+)(?=(?:请\s*)?(?:(?:根据|使用)\s*)?(?:联网|上网|搜索|查询|查找|核对外部|核实外部|search|look\s+up|browse|verify\s+online))/giu;
const pureAttachment = /^(?:请|帮我|请你|请先|please\s+)?\s*(?:(?:从|对|根据|在)?(?:这张|这个|上面|所附|刚才上传的|上传的)?(?:图(?:片|像)|截图|附件|文件|视频|文档)|(?:识别|看|读|总结|概括|提取|转写|分析|描述|解读)[^。！？?!]{0,24}(?:这张|这个|所附|附图|截图|图片|附件|文件)|(?:describe|read|extract|summari[sz]e|identify|transcribe)[^.!?]{0,30}(?:attached|image|screenshot|attachment|document))/iu;
const sourceRequest = /来源|出处|权威资料|参考资料|官方资料|\b(?:source|sources|citation|citations|references|official evidence)\b/iu;
const relativeDate = /(?:今天|今日|当天|昨天|昨日|前天|一昨日|明天|明日|后天|这[一几]天|本周|这周|上周|下周|本月|上个月|上月|下个月|下月|今週|先週|来週|今月|先月|来月)的?|\b(?:today|yesterday|tomorrow|this\s+(?:week|month)|last\s+(?:week|month)|next\s+(?:week|month))(?:['’]s)?\b/iu;
const currentWeb = /最新|近况|截至目前|实时|当前(?:价格|股价|新闻|比分|汇率|政策|版本)|最近|现任|刚刚发布|现价|新闻|天气|天気|ニュース|為替|発表|汇率|股价|航班(?:状态|延误)|赛况|公告|\b(?:latest|breaking|recent|real[ -]time|current|news|weather|exchange rates?|stock prices?|scores?)\b/iu;
const nonWebTask = /^(?:请\s*)?(?:(?:帮我|给我)\s*写|(?:(?:帮我|给我)\s*)?(?:翻译|润色|续写|改写|提取附件|概括附件|写(?:一首|一段|一篇|一封|一份|个|三个))|(?:please\s+)?(?:translate|rewrite|draft|write\s+(?:a\s+)?(?:poem|story|dialogue)\b|summari[sz]e\s+(?:this|the)\s+(?:file|attachment)))/iu;
const quotedTranslation = /^(?:[请請]\s*)?(?:把|[将將])\s*(?:“[^”]+”|「[^」]+」|『[^』]+』|"[^"]+")\s*(?:翻)?[译譯]成[\p{L}]{1,16}[。！.!]?$/u;
function isNonWebTask(question: string) {
  return nonWebTask.test(question) || quotedTranslation.test(question);
}
const openingGreeting = /^(?:你好|您好|嗨|早上好|晚上好|(?:hi|hello)\b)[\s，,。.!！?？:：]*/iu;
const datedPublicQuestion = /(?:什么|哪些|如何|多少|哪里|怎么|是否|消息|进展|发布|更新|价格|报道|事件|有[没无])|\b(?:what|who|how|which|when|where|announcement|release|report|update|status|happened)\b|(?:何|誰|どこ|どんな|状況|更新)/iu;
const personalConversation = /^(?:(?:我|你)(?:今天|昨天|最近)(?:的?(?:心情|想法|感觉|工作|聊天)|感觉|觉得|过得|好|开心|难过|很累)|(?:今天|昨天|最近)(?:我|你)(?:感觉|觉得|过得|开心|难过|很累)|(?:你|我)(?:还)?记得|how are you\b)/iu;
const broadComparison = /全(?:面|部)|综述|详细调查|深度研究|多(?:家|方|个来源)|\b(?:comprehensive|exhaustive|research survey|many sources)\b/iu;
const sourceDetail = /全文|原文|详细|核实|核对|交叉验证|对比|比较|规范|文档|上限|限制|默认|\b(?:full text|full article|verify|cross.check|compare|documentation|specification|limit|default)\b/iu;
const fullTextRequest = /全文|原文|\b(?:full text|full article)\b/iu;
const privateTopic = /(?:我叫|我是|私下|非公开)|(?:公司|团队|部门)(?:的)?内部(?:资料|文档|文件|记录)|(?:我的|我们的|本公司|公司内部|团队内部)(?:私人|客户|内部|地址|邮箱|电话|病历|诊断|病例|账号|账户|余额|姓名|身份|文件|数据|持仓|行程|订单|交易|成绩|密码|聊天|记忆)|(?:之前|前面的?|刚才的?|上述)(?:私信|附件|内[部容]|邮件|聊天|资料|文件|上文)|\b(?:confidential|internal\s+(?:data|document|details)|my\s+(?:medical\s+record|password|account|address|balance|phone|email|attachment|private\s+data)|our\s+(?:internal|customer\s+data))\b/iu;
const personalContact = /[\p{L}\d._%+-]+@[\p{L}\d.-]+\.[\p{L}]{2,}|(?:\+?\d[ -]?){10,16}(?!\d)|(?:(?:身份证|护照|银行卡|手机号|住址|收件人)\s*[:：])/u;
const relativeFragment = /^(?:(?:那|那么|还有|请|请问|再|怎么说|怎么样|呢|的|有关|相比|对比|什么|多少|如何|结果|情况|消息|进展|变化|新闻|来源|出处|资料|有没有|和|与)\s*)*$|^(?:and|how about|what about|it|that|those|more|same|updates?|news|results?|sources?|references?|compare|any|changes?|instead|as well|the|please|\s)+$/iu;
const bareSearchFollowup = /^(?:(?:你|您|那|那么|请|帮我|给我|还是|先|再|也|就|不能|能否|能不能)\s*)*(?:联网|上网|搜索|搜一下|检索|查一下|查一查|继续查)(?:查|查一下|找|一下|一查|搜索|查证|吧|啊|呀|下|呢|看|呗|嘛|吗|\s|[，,])*(?:[!！?？。]+)?$/iu;
const topicalResponseStyle = /^(?:请)?(?:给我|给出|列出|附上|标注|简洁|总结|provide|give|include|list)(?:[^。]{0,40})$/iu;
const topicAction = /^(?:你|您)(?=\s*(?:请|联网|上网|搜索|查询|查阅))\s*|^(?:(?:你好|请问|请|帮我|能否|可以|然后|并|再|根据联网资料|使用联网资料|联网|上网|搜索|搜一下|搜一搜|查(?:一下|一查|找|询|证|阅|(?:公开|官方)(?:资料|文件|记录|文档|来源))|核实|核对|检索|找(?:一下|一找)|看看)(?:\s*[:：，,]\s*|\s*))+|^(?:(?:please|can you|could you|would you|search(?: for)?|look up|browse(?: for)?|check(?: online)?|find)(?:[, :]\s*|\s+))+/iu;
const outputDirective = /[，,]\s*(?:并且?|然后|同时)?\s*(?:请\s*)?(?:列出|标明|注明|给出|提供|附上|告诉我|给我|用(?:简洁|详细|中英文|中文|英文|表格|列表)|(?:list|cite|include|provide|summari[sz]e)\s+)\s*[^。]*$/iu;
const topicTail = /(?:[\s，,、]+|并|以及)?(?:请)?(?:告诉我|给出|列出|附上|注明|标明|提供)(?:[^,，。]{0,12})?(?:来源|出处|结果|链接|资料)(?:[\s。!！?？]+)?$|[, ]+(?:and )?(?:please )?(?:cite|provide|include|list) (?:the )?(?:sources|citations|links|references)$/iu;
const whitespaceAndControls = /[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f]+/gu;
const sensitiveClause = /(?:附件|文件内容|用户记忆|个人记忆|聊天记录|完整对话|conversation history|full prompt|saved memory|attached (?:file|document))/iu;
const privateRelationship = /(?:我(?:的|们的)?|本人)(?:同事|同学|朋友|邻居|上司|老板|客户|员工|孩子|父亲|母亲|家人)|\b(?:my|our)\s+(?:co-?worker|colleague|friend|neighbor|boss|client|employee|child|parents?|family)\b|(?:私の|うちの)(?:同僚|友達|近所の|上司|子供|家族)/iu;
const privateHistory = /(?:我的|我们|我家|朋友|邻居|老板|同事|同学|孩子|家人|给我转账|我记得)|\b(?:my|our|company internal|myself|family|friend|colleague)\b|(?:私の|うちの|家族|同僚|友達|社内)/iu;
const personalNarrative = /(?:^|[，,。；;：:\s]|今天|昨天|最近|前天|刚才|前几天|后来)(?:我(?![国國方])|本人)|\bI\s+(?:am|was|had|got|live|work|went|feel|felt|lost|have been)\b|\b(?:mine|ours)\b|私[はがを]/iu;
const publicPersonAnchor = /(?:总统|总理|市长|部长|首席执行官|创始人|主演|演员|导演|科学家|角色|演讲)|\b(?:president|prime minister|mayor|chief executive|ceo|founder|actor|director|performer|scientist|character|speech)\b|(?:大統領|首相|市長|創設者|俳優|監督|登場人物|講演)/iu;
const claimIntro = /^(?:(?:听说|据说|有人说|有人称|有人传)|(?:i heard|people say|reportedly|according to what i heard)\b|(?:どうやら|うわさでは|と聞いた))\s*[，,:：]?\s*/iu;
const discussionIntro = /^(?:(?:我(?:们)?\s*(?:正在|在|想)?\s*)?(?:聊(?:一下|一聊|聊|的是)?|讨论(?:一下)?|介绍(?:一下)?|想了解|想知道)|tell me about|let's talk about|can we talk about|話(?:そう|したいのは))\s*[，,:：]?\s*/iu;
const privateUrlParameter = /^(?:access[._-]?token|refresh[._-]?token|token|key|api[._-]?key|auth|authorization|password|secret|signature|sig|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|jwt)$/iu;

function privateSearchClause(clause: string) {
  clause = searchPolicySpelling(clause);
  const subject = clause.replace(topicAction, "").replace(topicAction, "").replace(discussionIntro, "");
  return privateTopic.test(clause) || privateRelationship.test(clause) || personalContact.test(clause)
    || sensitiveClause.test(clause) || personalNarrative.test(subject);
}

/** Only short public text may be offered to a model deciding what to search. */
export function publicWebExcerpt(text: string, blockedValues: readonly string[], maximum: number) {
  if (!text.trim() || text.length > maximum || privateUnifiedWebInput(text, blockedValues)) return null;
  const normalized = decoded(text).trim();
  if (!normalized || normalized.length > maximum || privateSearchClause(normalized)
    || promptWebUrls(normalized).some(url => !publicUnifiedReadUrl(url, blockedValues))) return null;
  return normalized;
}

export function publicUnifiedReadUrl(value: string, blockedValues: readonly string[]) {
  const safe = providerWebUrl(value, blockedValues);
  if (!safe || privateUnifiedWebInput(safe, blockedValues)) return null;
  const url = new URL(safe);
  if ([...url.searchParams.keys()].some(name => privateUrlParameter.test(name.normalize("NFKC")))) return null;
  url.hash = "";
  return url.href;
}

export function webSearchOptedOut(prompt: string) {
  return explicitlyDeclinesSearch(decoded(prompt).trim().replace(openingGreeting, ""));
}

/** Admit a short public question for classification without predicting its topic or language. */
export function mayAskSemanticWebIntent(prompt: string, blockedValues: readonly string[]) {
  const text = publicWebExcerpt(prompt, blockedValues, 300);
  if (!text || promptWebUrls(text).length || /[\n<>{}[\]]/u.test(text)) return false;
  const normalized = searchPolicySpelling(text).replace(openingGreeting, "");
  if (!explicitSearch.test(normalized) && !sourceRequest.test(normalized) && !currentWeb.test(normalized)
    && !relativeDate.test(normalized) && !internationalCurrent.test(normalized)
    && (languageCorrection(text)
      || /^(?:请|能否|可以|请你|帮我|用.{1,8}话)*(?:解释|什么是|简述|定义|如何计算|说明一下)|^(?:please )?(?:define |explain (?:the (?:concept|principle) of |the difference between |how |why )|what (?:is|are) (?:an? |the concept of ))/iu.test(normalized)
      && !/发生|变化|发布|停运|停摆|中断|停电|突然|调整|原因|价格|事件|现状|版本|刚刚|选举|政策|\b(?:changed?|disrupted?|happened|price|policy|closed?|delays?|outage|stopped?|version|release|election|new|latest)\b/iu.test(normalized))) return false;
  const letters = Array.from(normalized.matchAll(/[\p{L}\p{N}]/gu)).length;
  return !explicitlyDeclinesSearch(normalized) && !isNonWebTask(normalized)
    && !personalConversation.test(normalized) && !privateHistory.test(normalized)
    && (letters >= (/\p{Script=Han}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(normalized) ? 6 : 10)
      || letters >= 3 && /[?？؟]/u.test(text));
}

/** The switch is permission. An explicit current link wins over implicit text search. */
export function mayUsePriorUnifiedSearchSubject(prompt: string) {
  if (prompt.length > 512) return false;
  const question = searchPolicySpelling(decoded(prompt)).trim().replace(openingGreeting, "");
  if (explicitlyDeclinesSearch(question)) return false;
  if (genericNewsSearchTopic(question)) return true;
  return searchFollowup(currentPublicClause(question)) !== undefined
    || bareSearchFollowup.test(question)
    || topicalSwitch.test(question)
    || relativeDate.test(question) && relativeFragment.test(withoutRelativeDate(question).replace(/[!?？！。]+$/u, "").trim());
}

export function decideUnifiedWebIntent(currentPrompt: string, permitted: boolean, canRead: boolean,
  hasAttachments = false, previousSubject?: UnifiedSearchSubject): ChatWebMode {
  if (!permitted) return "off";
  const prompt = searchPolicySpelling(decoded(currentPrompt)).trim();
  const question = prompt.replace(openingGreeting, "");
  if (explicitlyDeclinesSearch(question)) return "off";
  if (hasAttachments && pureAttachment.test(question)) {
    const separate = currentPrompt.replace(externalClauseBoundary, "\n").split(/[\n。！？?!；;]+/u).slice(1);
    if (!separate.some(clause => explicitSearch.test(clause) || promptWebUrls(clause).length && /阅读|读取|open|read/iu.test(clause))) return "off";
  }
  const clause = currentPublicClause(question);
  const privateClause = privateSearchClause(clause);
  const links = canRead && promptWebUrls(currentPrompt);
  if (links && links.length) return !privateClause && searchAlongsideLink.test(prompt.replace(urlLike, " ")) ? "search_and_read" : "read";
  if (privateClause || isNonWebTask(question) || personalConversation.test(question)) return "off";
  if (explicitSearch.test(question)) return "search";
  if (sensitiveClause.test(currentPrompt)) return "off";
  const followup = searchFollowup(clause);
  if (followup && !previousSubject && /^(?:还有呢|还有吗|what else|anything else|ほかには|他には)[?？。!！]*$/iu.test(question)) return "off";
  if (previousSubject && topicalSwitch.test(question)) return "search";
  if (followup?.operation === "resolve") return previousSubject || relativeDate.test(question) ? "search" : "off";
  if (followup || genericNewsSearchTopic(question) || requiresPublicVerification(question)) return "search";
  return currentWeb.test(question) || sourceRequest.test(question) || internationalCurrent.test(question)
    || relativeDate.test(question) && (datedPublicQuestion.test(question) || mayUsePriorUnifiedSearchSubject(question)) ? "search" : "off";
}

export function attachmentQuestionForWeb(prompt: string) {
  const parts = prompt.replace(externalClauseBoundary, "\n").split(/\n/u);
  const first = parts[0]?.trim();
  return first && parts.slice(1).some(part => explicitSearch.test(part))
    ? first : prompt + "\n请只依据图片中可见的内容回答与图片相关的部分，省略需要联网查证的信息。";
}

const bounded = (value: string, length: number) => Array.from(value).slice(0, length).join("").trim();

function queryWithTerms(topic: string, terms: readonly string[]) {
  const suffix = terms.filter(Boolean).join(" ");
  return suffix ? bounded(topic, 127 - Array.from(suffix).length) + " " + suffix : bounded(topic, 128);
}

function withoutRelativeDate(value: string) {
  return value.replace(new RegExp(relativeDate.source, "giu"), " ").replace(whitespaceAndControls, " ").trim();
}

function timeHintFor(prompt: string) {
  const relative = prompt.match(relativeDate)?.[0];
  return relative?.toLowerCase().replace(/\s+/gu, " ") ?? (currentWeb.test(prompt)
    ? /新闻|公告|ニュース|\b(?:breaking|news)\b/iu.test(prompt) ? "news" : "latest"
    : undefined);
}

function dateDays(localDate: string, offset: number) {
  const time = Date.parse(localDate + "T00:00:00Z");
  return new Date(time + offset * 86_400_000).toISOString().slice(0, 10);
}

function dateRange(localDate: string, prompt: string) {
  if (/前天|一昨日/u.test(prompt)) return { focus: dateDays(localDate, -2), start: -2, end: -2 };
  if (/昨天|昨日|\byesterday\b/iu.test(prompt)) return { focus: dateDays(localDate, -1), start: -1, end: -1 };
  if (/后天/u.test(prompt)) return { focus: dateDays(localDate, 2), start: -3, end: 0 };
  if (/明天|明日|\btomorrow\b/iu.test(prompt)) return { focus: dateDays(localDate, 1), start: -2, end: 0 };
  if (/今天|今日|当天|\btoday\b/iu.test(prompt)) return { focus: localDate, start: 0, end: 0 };
  if (/上周|先週|\blast week\b/iu.test(prompt)) {
    const day = (new Date(localDate + "T00:00:00Z").getUTCDay() + 6) % 7;
    return { focus: "", start: -day - 7, end: -day - 1 };
  }
  if (/本周|这周|今週|\bthis week\b/iu.test(prompt)) {
    const day = (new Date(localDate + "T00:00:00Z").getUTCDay() + 6) % 7;
    return { focus: "", start: -day, end: 0 };
  }
  if (/本月|上个月|上月|今月|先月|\b(?:this|last) month\b/iu.test(prompt)) {
    const now = new Date(localDate + "T00:00:00Z");
    const isLast = /上个月|上月|先月|\blast month\b/iu.test(prompt);
    const end = isLast ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0) : now.getTime();
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - Number(isLast), 1);
    return { focus: "", start: (start - now.getTime()) / 86_400_000, end: (end - now.getTime()) / 86_400_000 };
  }
  const forwardLook = /下周|下个月|下月|来週|来月|\bnext (?:week|month)\b/iu.test(prompt);
  const news = /新闻|公告|ニュース|\b(?:breaking|news)\b/iu.test(prompt);
  return { focus: forwardLook ? localDate : "", start: news || forwardLook ? -7 : -30, end: 0 };
}

function currentPublicClause(text: string) {
  const clauses = text.replace(urlLike, " ").replace(externalClauseBoundary, "\n").split(/[\r\n。；;！？?!]+/u).map(clause => clause.trim()).filter(Boolean);
  const first = (clauses.find(clause => explicitSearch.test(clause)) ?? clauses[0] ?? "").replace(whitespaceAndControls, " ").trim();
  const [command, ...rest] = first.split(/[，,]/u).map(part => part.trim());
  return command && bareSearchFollowup.test(command) && rest.length && rest.every(part => topicalResponseStyle.test(part)) ? command : first;
}

function checkedSearchSubject(subject: UnifiedSearchSubject | undefined, blockedValues: readonly string[]) {
  if (!subject || typeof subject.topic !== "string" || subject.topic.length > 384) return;
  const topic = publicWebExcerpt(subject.topic, blockedValues, 384);
  if (!topic || privateHistory.test(searchPolicySpelling(topic)) || personalNarrative.test(topic) || promptWebUrls(topic).length || /[<>[\]{}]/u.test(topic)
    || /\b(?:after|before):/iu.test(topic) || historyBridge(topic)) return;
  const rawTime = subject.timeHint;
  const timeHint = typeof rawTime === "string" && /^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/u.test(rawTime) ? rawTime
    : typeof rawTime === "string" ? timeHintFor(rawTime) : undefined;
  const { sourceLanguage, region, category, timeZone } = subject;
  return { topic: bounded(topic, 104), timeHint,
    ...(sourceLanguage && /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/iu.test(sourceLanguage) ? { sourceLanguage } : {}),
    ...(region && publicWebExcerpt(region, blockedValues, 80) ? { region } : {}),
    ...(category && /^(news|technical|person|product|policy|other)$/u.test(category) ? { category } : {}),
    ...(timeZone && /^[A-Za-z_/+-]{1,50}$/u.test(timeZone) ? { timeZone } : {}) };
}

export function planPublicWebSearch(currentPrompt: string, blockedValues: readonly string[], options?: SearchOptions):
{ request: UnifiedWebSearch } | { error: string } {
  if (privateUnifiedWebInput(currentPrompt, blockedValues)) return { error: "WEB_PRIVATE_INPUT" };
  const normalized = searchPolicySpelling(decoded(currentPrompt)).trim().replace(openingGreeting, "");
  if (explicitlyDeclinesSearch(normalized)) return { error: "WEB_TOOLS_NOT_ALLOWED" };
  const clause = currentPublicClause(normalized);
  if (privateSearchClause(clause)) return { error: "WEB_PRIVATE_INPUT" };
  const subjectClause = clause.replace(outputDirective, "").trim();
  const cleanTopic = subjectClause.replace(topicAction, "").replace(topicAction, "").replace(discussionIntro, "").replace(topicTail, "")
    .replace(/^(?:verify|fact[ -]?check|cross[ -]?check)\s+/iu, "")
    .replace(/(?:を)?(?:検索(?:して|し直して)|調べ(?:て|直して))(?:ください)?$/u, "")
    .replace(/(?:的)?(?:原文|全文)$/u, "").trim();
  const discoveredTopic = withoutRelativeDate(cleanTopic).replace(/^(?:那|那么|还有|和|与|and\b|what about\b)\s*/iu, "")
    .replace(/(?:呢|怎么样|是什么|有哪些|如何)[\s，,]*$/u, "").trim();
  const relative = relativeDate.test(clause);
  const topicalFollowup = /^\s*(?:那|那么|还有|and\b|how about\b|what about\b)/iu.test(clause);
  const timeOnly = ["最新", "最近", "latest", "recent"].includes(discoveredTopic.replace(/的$/u, "").toLowerCase());
  const followup = searchFollowup(subjectClause);
  const broadNews = genericNewsSearchTopic(cleanTopic);
  const newsContinuation = broadNews && options?.previousSubject && isNewsSubject(options.previousSubject);
  const trulyRelative = newsContinuation || !broadNews && (Boolean(followup) || bareSearchFollowup.test(clause)
    || timeOnly
    || (relative || topicalFollowup || explicitSearch.test(clause)) && relativeFragment.test(discoveredTopic));
  const prior = trulyRelative ? checkedSearchSubject(options?.previousSubject ?? (options?.previousTopic
    ? { topic: options.previousTopic, timeHint: options.previousTimeHint } : undefined), blockedValues) : undefined;
  const genericNews = /^(?:新闻|消息|报道|要闻|ニュース|news)$/iu.test(discoveredTopic);
  const topic = bounded((newsContinuation ? prior?.topic : undefined) ?? broadNews ?? (trulyRelative ? (prior?.topic ?? (genericNews ? discoveredTopic : "")) : discoveredTopic), 128);
  if (!topic) return { error: "WEB_SEARCH_QUERY_REQUIRED" };
  const facet = followup?.focus && prior ? searchFacet(subjectClause, followup.focus) : "";
  const now = options?.localDate;
  const asksForRecentChanges = followup?.operation === "refresh" || followup?.focus === "outcome" || followup?.focus === "changes";
  const timeHint = broadNews && !relative ? "news" : timeHintFor(clause) ?? (asksForRecentChanges ? "latest" : prior?.timeHint);
  const range = options && now && /^\d{4}-\d{2}-\d{2}$/u.test(now) && timeHint ? dateRange(now, timeHint) : undefined;
  const window = range && now && options ? { from: dateDays(now, range.start), through: dateDays(now, range.end), timeZone: options.timeZone } : undefined;
  // DeepSeek date filters use UTC. Give its candidate retrieval a day of
  // boundary tolerance, then enforce the actual local calendar in ranking.
  const suffix = range && now && !/\b(?:after|before):/iu.test(topic)
    ? [range.focus, "after:" + dateDays(now, range.start - 1), "before:" + dateDays(now, range.end + 2)].filter(Boolean).join(" ") : "";
  const query = queryWithTerms(topic, [facet, suffix]);
  const broad = broadComparison.test(clause);
  const requestedLanguage = requestedWebSourceLanguage(clause);
  const details = sourceDetail.test(clause) || requiresPublicVerification(clause) || requestedLanguage !== undefined;
  const needContent = broad || fullTextRequest.test(clause);
  const originalQuestion = !trulyRelative && options && (details || broad || relative)
    && Array.from(clause).length <= 96 && clause === normalized.trim().replace(/[！？?!。]+$/u, "").trim()
    && !/[<>[\]{}]/u.test(clause)
    && !/\b(?:my|our|we|you|your)\b|(?:我|你)(?:的|们)/iu.test(clause) ? subjectClause : undefined;
  // An alternate drops provider date filters while retaining the local
  // evidence window. For a verification request without such filters, ask
  // for a first-party source using the prompt's language or stated preference.
  const official = searchOfficialTerms(subjectClause, requestedLanguage);
  const addOfficial = details && !query.toLowerCase().includes(official.toLowerCase());
  const refinementQuery = suffix || addOfficial || options && !query.toLowerCase().includes(official.toLowerCase())
    ? queryWithTerms(topic, [facet, addOfficial || !suffix ? official : "", range?.focus ?? ""]) : undefined;
  return { request: { operation: "search", query, topic, count: broad ? 24 : unifiedSearchDefaultCount,
    needContent, ...(details && !needContent ? { verifyContent: true } : {}),
    ...(refinementQuery && refinementQuery !== query ? { refinementQuery } : {}),
    ...(timeHint ? { timeHint } : {}), ...(originalQuestion ? { originalQuestion } : {}), ...(window ? { window } : {}) } };
}

function publicHistoryQuestion(question: unknown, blockedValues: readonly string[]) {
  if (typeof question !== "string" || question.length > 384) return undefined;
  const normalized = publicWebExcerpt(question, blockedValues, 384);
  if (!normalized || privateHistory.test(searchPolicySpelling(normalized)) || isNonWebTask(searchPolicySpelling(normalized))
    || promptWebUrls(normalized).length || normalized.includes("\n")
    || /[<>[\]{}]/u.test(normalized)) return undefined;
  return normalized;
}

/** Prior user text is inspected locally and never submitted as an original question. */
export function priorQuestionSearchTopic(question: unknown, blockedValues: readonly string[]): UnifiedSearchSubject | undefined {
  const normalized = publicHistoryQuestion(question, blockedValues);
  if (!normalized) return undefined;
  const clause = currentPublicClause(searchPolicySpelling(normalized));
  const mentionsPublicTitle = clause.includes("《") && clause.includes("》");
  const publicClaim = claimIntro.test(clause);
  if (!mentionsPublicTitle && !publicClaim && !publicPersonAnchor.test(clause)
    && !relativeDate.test(clause) && !currentWeb.test(clause) && !internationalCurrent.test(clause) && !explicitSearch.test(clause)
    && !/(?:如何|什么|哪些|区别|规则|情况|状态|发生|政策|文档|规范|起源|意味着|数据|多少|为什么|发布会|公开)|\b(?:who|what|which|where|when|why|how|compare|conference|launch)\b|(?:何|誰|どこ|発表|について)/iu.test(clause)) {
    return undefined;
  }
  const planned = planPublicWebSearch(clause, blockedValues);
  if ("error" in planned || !planned.request.topic) return undefined;
  const topic = planned.request.topic.replace(claimIntro, "").replace(discussionIntro, "")
    .replace(/^(?:(?:what (?:are|is)|who (?:was|is)|when (?:did|was|is)|how (?:is|to|does)|which)\s+)|^(?:什么是|请问|如何)/iu, "")
    .replace(/(?:\s*(?:的)?(?:是什么|有什么|怎么样|如何|有哪些|有哪些方式))$/u, "").trim();
  return topic.length >= 3 && !relativeFragment.test(topic)
    ? checkedSearchSubject({ topic, timeHint: planned.request.timeHint }, blockedValues) : undefined;
}

export function isNewsSubject(subject: UnifiedSearchSubject) {
  return subject.category === "news" || /新闻|新聞|要聞|头条|發生|发生|news|headlines|ニュース|뉴스/iu.test(subject.topic);
}

/** Newest first. An unscreenable or potentially unrelated turn ends continuity. */
export function recentUnifiedSearchSubject(turns: readonly PriorUnifiedSearchTurn[],
  blockedValues: readonly string[]): UnifiedSearchSubject | undefined {
  const amendments: string[] = [];
  for (const turn of turns.slice(0, unifiedSearchContextDepth)) {
    const normalized = publicHistoryQuestion(turn.question, blockedValues);
    if (!normalized) return;
    if (languageCorrection(normalized)) continue;
    const stored = turn.searchSubject ? checkedSearchSubject(turn.searchSubject, blockedValues) : typeof turn.searchTopic === "string"
      ? checkedSearchSubject({ topic: turn.searchTopic, timeHint: turn.searchTimeHint }, blockedValues) : undefined;
    if (!stored && searchFollowup(normalized)?.operation === "continue") continue;
    if (!stored && (topicalSwitch.test(normalized) || relativeDate.test(searchPolicySpelling(normalized))
      && mayUsePriorUnifiedSearchSubject(normalized))) {
      if (amendments.length < 4) amendments.unshift(normalized);
      continue;
    }
    const subject = stored ?? priorQuestionSearchTopic(normalized, blockedValues);
    if (subject) return amendments.length ? { ...subject, amendments } : subject;
    if (!historyBridge(normalized) && !mayUsePriorUnifiedSearchSubject(normalized)) return;
  }
}

/** Project only the public clause and a checked public topic into the planner. */
export function semanticSearchInput(prompt: string, previous: UnifiedSearchSubject | undefined,
  clock: { utcIso: string; timeZone: string }, blocked: readonly string[], conditional = false): SemanticSearchInput | undefined {
  if (webSearchOptedOut(prompt) || privateUnifiedWebInput(prompt, blocked)) return undefined;
  const normalized = decoded(prompt).trim().replace(openingGreeting, "");
  const projected = normalized.replace(urlLike, " ");
  const question = publicWebExcerpt(projected, blocked, 768) ?? publicWebExcerpt(currentPublicClause(normalized), blocked, 384);
  if (!question) return undefined;
  const subject = previous && genericNewsSearchTopic(searchPolicySpelling(question)) && !isNewsSubject(previous)
    ? undefined : checkedSearchSubject(previous, blocked);
  const amendments = previous?.amendments?.slice(-4).flatMap(value => publicHistoryQuestion(value, blocked) ?? []) ?? [];
  return { utcIso: clock.utcIso, timeZone: clock.timeZone, question, ...(conditional ? { conditional: true } : {}),
    ...(explicitSearch.test(searchPolicySpelling(currentPublicClause(question))) ? { explicitLookup: true } : {}),
    ...(broadComparison.test(searchPolicySpelling(question))
      || /深入|調查|多角度|分(?:類|类)|deep dive|in-depth|investigat|systematic|broad coverage|systematisch|詳しく|徹底|심층/iu.test(question)
      || /\b(?:1[7-9]|[2-9][0-9])\s*(?:sources|articles|reports|篇|條|条|件|本)/iu.test(question) ? { research: true } : {}),
    previous: subject && amendments.length ? { ...subject, amendments } : subject };
}

/** The caller may dispatch this single distinct alternate after weak evidence. */
export function refineUnifiedWebSearch(request: UnifiedWebSearch): UnifiedWebSearch | undefined {
  const { originalQuestion: _originalQuestion, refinementQuery, ...terms } = request;
  const query = refinementQuery?.trim() ?? request.query.replace(/\s(?:after|before):\d{4}-\d{2}-\d{2}/giu, "").trim();
  if (!query || query === request.query) return;
  return { ...terms, query, count: Math.min(unifiedSearchMaximumCount, 2 * (request.count ?? unifiedSearchDefaultCount)), needContent: false,
    ...(request.needContent ? { verifyContent: true } : {}) };
}

export function planUnifiedWeb(
  mode: EnabledWebMode, currentPrompt: string, blockedValues: readonly string[] = [], options?: SearchOptions,
): { plan: UnifiedWebPlan } | { error: string } {
  if (webSearchOptedOut(currentPrompt)) return { error: "WEB_TOOLS_NOT_ALLOWED" };
  const requests: UnifiedWebRequest[] = [];
  if (mode === "read" || mode === "search_and_read") {
    const urls = promptWebUrls(currentPrompt);
    if (!urls.length) return { error: "WEB_READ_URL_REQUIRED" };
    const safe = urls.map(url => publicUnifiedReadUrl(url, blockedValues));
    if (safe.some(url => url === null)) return { error: "WEB_READ_URL_UNSAFE" };
    const unique = new Set(safe);
    if (unique.size > maxRequestedReadUrls) return { error: "WEB_READ_LIMIT" };
    for (const url of unique) if (url) requests.push({ operation: "read", url });
  }
  if (mode === "search" || mode === "search_and_read") {
    const searched = planPublicWebSearch(currentPrompt, blockedValues, options);
    if ("error" in searched) {
      if (searched.error !== "WEB_SEARCH_QUERY_REQUIRED" || !requests.length) return searched;
    } else requests.push(searched.request);
  }
  return { plan: { mode, requests, ...(mode !== "read" && options ? {
    allowRefinement: true,
  } : {}) } };
}
