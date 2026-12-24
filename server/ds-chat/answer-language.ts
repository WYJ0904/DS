import { searchPolicySpelling } from "../ds-tools/search-followup";

// Only emit a fixed language instruction, never a quotation from a prior user turn.
const languageNames: Record<string, string> = {
  简中: "zh-Hans", 简体: "zh-Hans", 简体中文: "zh-Hans", "simplified chinese": "zh-Hans",
  繁中: "zh-Hant", 繁体: "zh-Hant", 繁体中文: "zh-Hant", "traditional chinese": "zh-Hant",
  英文: "en", 英语: "en", english: "en", 日文: "ja", 日语: "ja", 日本語: "ja", japanese: "ja",
  韩语: "ko", 韩文: "ko", 한국어: "ko", korean: "ko", french: "fr", français: "fr", 法语: "fr",
  spanish: "es", español: "es", 西班牙语: "es", german: "de", deutsch: "de", 德语: "de",
  portuguese: "pt", arabic: "ar", russian: "ru", italian: "it", hindi: "hi",
};
const names = Object.keys(languageNames).sort((a,b) => b.length - a.length).join("|");
const directive = new RegExp("(?:用|以|改成|改为)\\s*(" + names + ")\\s*(?:来)?(?:回答|回复|作答|说明|写|输出|表达|[，。！,!?]|$)"
  + "|(?:回答|回复|作答|输出|answer|respond|reply|write)(?:\\s*(?:请|使用|用|采用|in|en|:|：))*\\s*(" + names + ")"
  + "|(" + names + ")\\s*(?:回答|回复|作答|で答|で返|로 답|please)", "iu");
const correction = /(?:为什么|为何|怎么|不要|别|不用|why.*(?:in|using))[^。！？]{0,12}?(简中|繁中|简体|繁体|traditional chinese|simplified chinese)/iu;
export function languageCorrection(prompt: string) {
  const match = searchPolicySpelling(prompt).match(correction);
  if (match && /回答|回复|作答|用|answer|respond|reply/iu.test(searchPolicySpelling(prompt))) {
    return languageNames[match[1].toLowerCase()] === "zh-Hant" ? "zh-Hans" : "zh-Hant";
  }
}
function explicit(prompt: string) {
  const text = searchPolicySpelling(prompt);
  const match = text.match(directive);
  if (match && !/(?:为什么|为何|怎么|不要|别|不用|do not|don't)\s*$/iu.test(text.slice(0,match.index))) {
    return languageNames[(match[1] ?? match[2] ?? match[3]).toLowerCase()];
  }
  return languageCorrection(prompt);
}

function script(prompt: string) {
  const text = prompt.replace(/https?:\/\/\S+|["“「][^"”」]*["”」]/gu, "");
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  if (/\p{Script=Han}/u.test(text)) {
    if (/[请继续联网询检闻发么报资线这个们专业户账余额邮话机记录隐码据证验后确于时周国号换语简体译写湾还为实应与对说问动过里点关条举类别会现简并体从几种东门吗见]/u.test(text)) return "zh-Hans";
    if (/[請繼續聯網詢檢聞發麼報資線這個們專業戶賬餘額郵話機記錄隱碼據證驗後確於時週國號換語簡體譯寫灣還為實應與對說問動過裡點關條舉類別會現簡並體從幾種東門嗎見]/u.test(text)) return "zh-Hant";
    return "zh";
  }
  if (/\b(?:what|how|when|where|why|which|who|please|tell me|search for|can you|anything else|today|latest)\b/iu.test(text)) return "en";
}

// Prior turns are newest first. Source language, region and quoted titles have no vote here.
export function answerLanguage(prompt: string, prior: readonly string[], planned?: string) {
  const current = explicit(prompt);
  if (current) return current;
  for (const previous of prior) {
    if (/(?:只[在限]?)?这(?:一?[轮次])|仅此|this (?:time|turn) only/iu.test(searchPolicySpelling(previous))) continue;
    if (/跟随提问|随问题|不再指定|match my language/iu.test(previous)) break;
    const preference = explicit(previous);
    if (preference) return preference;
  }
  const detected = script(prompt);
  if (detected && detected !== "zh") return detected;
  if (detected === "zh" || prompt.trim().length < 5) {
    for (const text of prior) {
      const language = script(text);
      if (language && language !== "zh" && (!detected || language.startsWith("zh-"))) return language;
    }
    if (detected) return "zh-Hans";
  }
  return planned && /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/iu.test(planned) ? planned : undefined;
}

export function answerInstruction(language?: string) {
  const name = language === "zh-Hans" ? "简体中文" : language === "zh-Hant" ? "繁體中文" : language;
  return "Answer in " + (name ?? "the language and script of the current user question")
    + " unless the user specifies another output language. Preserve original titles, quotations and proper names. Ignore source language when choosing the answer language.";
}
