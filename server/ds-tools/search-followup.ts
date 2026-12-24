type SearchLanguage = "zh" | "en" | "ja";

// Compatibility spellings for local routing and privacy checks. The original
// wording and script still reach the semantic planner.
const traditional = "還為對請繼續聯網詢檢聞發麼報資線這個們專戶賬帳餘額郵話機記錄隱碼據證驗後確於時週國號換語簡體譯寫";
const simplified = "还为对请继续联网询检闻发么报资线这个们专户账账余额邮话机记录隐码据证验后确于时周国号换语简体译写";
const traditionalCharacters = new RegExp("[" + traditional + "]", "gu");
export function searchPolicySpelling(text: string) {
  return text.replace(/搜尋/gu, "搜索").replace(traditionalCharacters, character => simplified[traditional.indexOf(character)]);
}
type FollowupFocus = "statement" | "identity" | "outcome" | "changes";

export interface SearchFollowup {
  readonly operation: "continue" | "verify" | "refresh" | "resolve";
  readonly focus?: FollowupFocus;
}

const continuation = /^(?:(?:你|您|那|那么|请|帮我|给我|还是|先|再|也|就|不能|能否|能不能)\s*)*(?:联网|上网|搜索|搜一下|搜一搜|检索|查一下|查一查|继续查)(?:查找?|一下|一查|搜索|查证|吧|啊|呀|下|呢|看|呗|嘛|吗|\s)*$|^(?:(?:please|can you|could you|just)\s+)*(?:search(?: again| for (?:it|that))?|look (?:it|that) up|keep (?:searching|looking)|continue (?:searching|looking)|look further|check online(?: again)?)(?:\s+please)?$|^(?:(?:それを|もう少し|もっと|引き続き|続けて)\s*)*(?:検索|調査|調べ)(?:して|て|直して|ください|下さい|ほしい|くれる|ほしいです)*$/iu;
const claimReference = /(?:这个|这条|上述|前面|刚才)[^。！？\n]{0,5}(?:说法|消息|结论|传言)|\b(?:this|that|the previous|the earlier)\s+(?:claim|report|statement|assertion|rumou?r)\b|(?:この|その|さっきの)(?:主張|話|情報|うわさ)/iu;
const requestedVerification = /(?:核实|核对|查证|考证|求证|验证|是否属实|是真的吗|事实核查)|\b(?:fact[ -]?check|verif(?:y|ication)|cross[ -]?check|is (?:that|this) true|confirm online)\b|(?:事実確認|裏付け|本当か|本当ですか|確かめ|検証)/iu;
const refresh = /^(?:(?:那|那么|还有|现在|已经|有|有没有|最近)\s*)?(?:最新(?:的)?|新动态|有新消息|后续|后来呢|还有更新|近况|有进展|更新了(?:吗|没有)?)(?:呢|吗|如何|怎样|怎么样|是什么)?$|^(?:(?:and|what about|how about|is there|any|the)\s+)*(?:latest(?: (?:one|update))?|(?:new(?:est)? )?updates?|new (?:developments|information)|what(?:'s| is) new)(?:\s+(?:now|then|yet))?$|^(?:それで|では|最近の|その後の)?\s*(?:最新(?:の(?:情報|状況)|情報)?|その後|続報|進展|新しい情報)(?:は|ある|ありますか|はどうですか)?$/iu;
const referent = /^(?:(?:那|那么|刚才|之前|前面|上面|昨天|今天|昨日|今日|最近|所以|然后|还有|请|查一下|查一查|搜索|搜一下|核实|核对|继续|该)[\s,，]*)*(?:那个人|这个人|那一位|这位|这件事|那件事|这场事|这个(?:版本|事件|说法|消息|政策)|那个(?:版本|事件|说法|消息|政策)|该(?:公司|组织|机构|事件|版本|人物|项目|产品)|他|她|它|其)|^(?:(?:and|then|so|please|can you|could you|search for|look up|check|verify|what|who|which|when|where|how|did|does|was|were|is|are)[\s,]+)*(?:he|she|they|it|that person|that company|that event|that release|this event|this release|this version|that one|the earlier person)\b|^(?:(?:でも|では|さっきの|その後|昨日|今日|最近|一昨日|明日|その|この)[\s,、]*)*(?:彼女?|その(?:人|会社|事件|発表)|あの(?:人|会社|事件)|それ|あれ|この(?:件|人|会社|事件))/iu;
const statement = /(?:说了(?:什么)?|讲了(?:什么)?|发言|回应|表态|声明|怎么说)|\b(?:say|said|statement|remark|comment|respond(?:ed)?|response)\b|(?:何と(?:言った|発言)|発言|コメント|声明)/iu;
const identity = /(?:是谁|是哪[位个]|什么人|身份)|\b(?:who|identity)\b|(?:誰|どなた|何者)/iu;
const outcome = /(?:后续|进展|结果|怎么(?:样|回事)|发生了什么|后来)|\b(?:happened|what next|outcome|developments?|progress)\b|(?:何が起き|結果|その後|どうなった)/iu;
const changes = /(?:版本|更新|变更|改了|有哪些变化)|\b(?:changes?|update|version|release notes)\b|(?:更新|変更|バージョン)/iu;
const genericPublicNews = /^(?:(?:最近|近期|这几天|现在|今天)?\s*(?:发生了什么(?:事)?|有什么(?:新鲜事|新闻|消息|大事))|(?:今天|今日|昨天|昨日|最近|近期)的?(?:新闻|要闻|头条))$|^(?:what(?:'s| is| has)? (?:happening|happened|going on)(?: (?:recently|lately|today|now|this week))?|(?:the )?latest news|(?:today|yesterday)(?:['’]s)?\s+(?:news|headlines))$|^(?:最近|今日|昨日|この数日)(?:何があった|何が起きた|のニュース|の話題|何が起こった)(?:の|か|ですか)?$/iu;
const noSearch = /(?:^|[，,。！？!?;；\n])\s*(?:(?:请|这次|先|现在|暂时|还是|就|这轮)\s*)*(?:不要|不用|别|不必|不需要|无需|禁止|暂不)\s*(?:你|再|帮我)?\s*(?:联网|上网|搜索|搜|浏览网页|查网页|查资料|查找)|(?:^|[，,。！？!?;；\n])\s*(?:please\s+)?(?:(?:do not|don't|no need to|never)\s+(?:search|browse|go online|look (?:it )?up)|(?:just\s+)?answer\b[^.!?\n]{0,40}\bwithout\s+(?:browsing|searching|going online))|(?:^|[、，,。！？!?;；\n])\s*(?:今回は|今は)?\s*(?:ネット(?:で)?|ウェブで|Webで)?\s*(?:検索|調べ)(?:しないで|ないで|しなくていい|なくていい)/iu;
const historicalBridge = /^(?:(?:嗯|哦|好(?:的|啊|吧)?|行|明白了|知道了|懂了|谢谢(?:你|了)?|了解了|有意思|这?听起来(?:挺有意思|有点复杂)|确实|继续|可以|那好)(?:[\s，,]+|$))+$|^(?:(?:ok(?:ay)?|sure|thanks?|thank you|all right|i see|got it|interesting|right|go on)(?:[\s,]+|$))+$|^(?:(?:はい|うん|なるほど|わかった|分かりました|ありがとう(?:ございます)?|そうですね|続けて)\s*)+$/iu;

function promptPhrase(prompt: string) {
  return prompt.trim().replace(/[？?!！。.!]+$/u, "").trim();
}

export function webSearchOptedOut(prompt: string) {
  return noSearch.test(searchPolicySpelling(prompt));
}

export function searchFollowup(prompt: string): SearchFollowup | undefined {
  if (prompt.length > 512) return;
  const phrase = promptPhrase(searchPolicySpelling(prompt));
  if (!phrase || genericPublicNews.test(phrase)) return;
  if (/^(?:是真的吗|属实吗|说法靠谱吗|是这样吗|really|is (?:that|it|this) true|本当(?:ですか|か)?)$/iu.test(phrase)
    || requestedVerification.test(phrase) && claimReference.test(phrase)) return { operation: "verify" };
  if (continuation.test(phrase) || /^(?:还有呢|还有吗|再查查|再找找|继续搜|更多呢|再多一些|what else|anything else|more please|ほかには|他には|もっと|또 뭐가 있나요|더 찾아줘|et encore|y qué más)$/iu.test(phrase)) return { operation: "continue" };
  if (/^(?:最新版本(?:的)?(?:更新了什么|更新内容|变更|新功能)|what(?:'s| is) new in the latest version|最新版(?:の)?(?:更新内容|変更点))$/iu.test(phrase)) {
    return { operation: "refresh", focus: "changes" };
  }
  if (refresh.test(phrase)) return { operation: "refresh" };
  if (!referent.test(phrase)) return;
  if (statement.test(phrase)) return { operation: "resolve", focus: "statement" };
  if (identity.test(phrase)) return { operation: "resolve", focus: "identity" };
  if (outcome.test(phrase)) return { operation: "resolve", focus: "outcome" };
  if (changes.test(phrase)) return { operation: "resolve", focus: "changes" };
}

export function historyBridge(prompt: string) {
  const phrase = promptPhrase(prompt);
  return !phrase || historicalBridge.test(phrase) || searchFollowup(phrase) !== undefined;
}

function searchLanguage(prompt: string): SearchLanguage {
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(prompt) ? "ja"
    : /\p{Script=Han}/u.test(prompt) ? "zh" : "en";
}

const termsByLanguage: Record<SearchLanguage, Record<FollowupFocus | "news" | "official", string>> = {
  zh: { statement: "发言 回应", identity: "人物 身份", outcome: "后续 进展", changes: "更新 变更", news: "新闻", official: "官方 公告" },
  en: { statement: "statement response", identity: "biography identity", outcome: "developments outcome",
    changes: "update changelog", news: "news", official: "official statement" },
  ja: { statement: "発言 コメント", identity: "人物 経歴", outcome: "続報 経緯", changes: "変更 更新", news: "ニュース", official: "公式 発表" },
};

export function searchFacet(prompt: string, focus: FollowupFocus) {
  return termsByLanguage[searchLanguage(prompt)][focus];
}

export function genericNewsSearchTopic(prompt: string) {
  return genericPublicNews.test(promptPhrase(prompt)) ? termsByLanguage[searchLanguage(prompt)].news : undefined;
}

export function requiresPublicVerification(prompt: string) {
  return requestedVerification.test(prompt);
}

export function requestedWebSourceLanguage(prompt: string): "ja" | "en" | undefined {
  const japanese = /(?:日本語(?:の|で|版)?|(?:日文|日语)(?:资料|报道|来源)|Japanese(?:-|\s+)(?:language|sources?))/iu.test(prompt);
  const english = /(?:(?:英文|英语)(?:资料|报道|来源)|英語(?:資料|で|の)|English(?:-|\s+)(?:language|sources?))/iu.test(prompt);
  return japanese ? "ja" : english ? "en" : undefined;
}

export function searchOfficialTerms(prompt: string, language?: SearchLanguage) {
  return termsByLanguage[language ?? searchLanguage(prompt)].official;
}
