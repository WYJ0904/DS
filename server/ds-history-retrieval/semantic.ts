import { matchingHistoryTerm, normalizeHistoryText, type HistorySearchQuery } from "./lexical";

const concepts = {
  address: {
    question: /(?:怎么|怎麼|怎样|怎樣|如何).{0,12}(?:[称稱]呼我|叫我|喊我)(?!的)|(?:叫我|[称稱]呼我)(?!的).{0,6}(?:什么|什麼|哪[一]?[个個])|(?:我的|我用的).{0,5}(?:[称稱]呼|[昵暱][称稱]|[绰綽][号號]).{0,6}(?:什么|哪个)|\b(?:how (?:should|do) you (?:address|call) me|what (?:should you call me|(?:is|was) my (?:preferred name|nickname)))\b/u,
    evidence: /(?:不(?:喜[欢歡]|想|要)|[讨討][厌厭]|[别別]用|[别別]再).{0,18}(?:全名|本名|姓氏)|(?:[请請]|喜[欢歡]|偏好|以[后後]|平[时時]|熟人|朋友|可以|[别別]再).{0,14}(?:叫我|喊我|[称稱]呼我)(?!什么|如何|吗|么)|(?:我的|我用的)(?:[昵暱][称稱]|[绰綽][号號])是|\b(?:i (?:go by|prefer to be called|don't like being called by)|please call me|my nickname is)\b/u,
    terms: ["全名", "本名", "姓氏", "叫我", "喊我", "称呼我", "稱呼我", "昵称", "暱稱", "绰号", "go by", "call me", "being called", "nickname is"],
  },
  language: {
    question: /(?:用|写成|讲|说|偏好|指定).{0,8}(?:什么|哪种|哪一门).{0,6}(?:语言|文字)|(?:什么|哪种)(?:语言|文字).{0,8}(?:回复|回答|沟通)|\b(?:what|which) language (?:should (?:you|we) use|do i prefer)\b/u,
    evidence: /(?:我喜欢|我偏好|我习惯|以后|长期|请都|只用|一律|统一|不要用).{0,14}(?:中文|简体|繁体|普通话|粤语|英文|英语|日语|法语|德语|韩语|西班牙语)|\b(?:(?:i prefer|please always (?:answer|write)|use only|from now on use) (?:in )?(?:chinese|english|cantonese|japanese|french|german|korean|spanish))\b/u,
    terms: ["中文", "简体", "繁体", "普通话", "粤语", "英文", "英语", "日语", "法语", "德语", "韩语", "西班牙语", "i prefer", "use only", "please always"],
  },
  plan: {
    question: /(?:之前|以前|上次|先前|当时|原来|原先|原定|旧的).{0,18}(?:计划|方案|安排|做法|路线)|(?:计划|方案|安排|做法).{0,12}(?:继续|延续|照做).{0,5}$|\b(?:prior|previous|earlier|original) (?:plan|approach|roadmap)\b|\b(?:plan|approach|roadmap) (?:we|i) (?:previously |already )?(?:agreed|decided|settled)\b/u,
    evidence: /(?:敲定|确定|决定|约定|采用|改为|修订|最初|原定).{0,24}(?:计划|方案|安排|步骤|路线|做法|阶段|里程碑)|(?:计划|方案|路线图|接下来的安排).{0,20}(?:敲定|确定|决定|改为|修订|是|如下|分成|定在|保留)|分(?:成)?[一二两三四五六七八九十\d]{1,2}(?:步|期|阶段)|下一步(?:是|先|将)|\b(?:decided to|agreed to|settled on|roadmap (?:is|has)|next step is|plan (?:is|was|has))\b/u,
    terms: ["敲定", "计划", "方案", "路线图", "里程碑", "下一步", "原定先", "更正", "分两步", "分三步", "分四步", "decided to", "agreed to", "settled on", "roadmap", "next step", "plan"],
  },
} as const;

export type HistoryFocus = {
  kind: keyof typeof concepts;
  subjects: string[];
};

const planBoilerplate = /(?:我们|咱们|你们|给我|替我|告诉我|还记得|记得|我的|我|你|把|跟|按照|按|照着|根据|沿用|使用|接着|继续|执行|延续|遵循|第[一二两三四五六七八九十\d]{1,2}(?:步|期|阶段)|下一步|先做|先前|以前|之前|上次|当时|原来|原先|原定|旧的|定下|制定|确认|确定|决定了|定了|决定|敲定|约定|计划|方案|安排|做法|路线图|路线|什么|哪些|哪个|是不是|好吗|一下|的|是|吧|吗|呀|呢|了)|\b(?:a|the|there|we|i|us|my|our|could|can|do|did|you|tell|me|what|which|where|please|continue|follow|with|as|from|to|by|of|for|use|using|carry|on|out|prior|previous|earlier|original|plan|approach|roadmap|previously|already|before|agreed|decided|settled|remember|was|is)\b/gu;

function planSubjects(question: string) {
  const clause = question.split(/[，,。；;!?！？]+/u).find(part => concepts.plan.question.test(part)) ?? question;
  const subject = clause.replace(planBoilerplate, " ");
  const chunks = subject.match(/[\p{Script=Han}]+|[a-z0-9]+(?:[._-][a-z0-9]+)*/gu) ?? [];
  // Preserve contiguous names that the segmenter treats as separate characters.
  const words = chunks.map(chunk => chunk.replace(/项目$/u, "")).filter(word => word && word !== "project");
  return [...new Set(words)].slice(0, 4);
}

export function asksForHistoryRecap(input: string) {
  if (input.length > 160) return false;
  const question = normalizeHistoryText(input).replace(/[?？。！!]+$/u, "");
  return /^(?:你还记得)?(?:(?:我们|你我)(?:上次|上回|之前)(?:一起)?(?:聊|谈|说)(?:了|到)(?:些?什么|哪(?:儿|里|一步)?)(?:了|吗)?|我(?:上次|之前|以前)和你(?:说|聊)(?:过|了)(?:些?什么)(?:了吗)?)$|^(?:what did (?:we discuss|i tell you) last time|where did we leave off)$/u.test(question);
}

export function semanticHistoryFocus(input: string): HistoryFocus | null {
  const question = normalizeHistoryText(Array.from(input).slice(0, 160).join(""));
  for (const kind of ["address", "language", "plan"] as const) {
    if (concepts[kind].question.test(question.replace(/[?？。！!]+$/u, ""))) {
      return { kind, subjects: kind === "plan" ? planSubjects(question) : [] };
    }
  }
  return null;
}

export function matchHistoryFocus(text: string, focus: HistoryFocus) {
  const asciiWords: readonly string[] = text.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/gu) ?? [];
  if (!focus.subjects.every(subject => /^[a-z0-9._-]+$/u.test(subject)
    ? asciiWords.includes(subject) : matchingHistoryTerm(text, subject))) return null;
  const concept = concepts[focus.kind];
  for (const clause of text.matchAll(/[^。!?！？；;]+[!?！？]?/gu)) {
    if (concept.question.test(clause[0])
      || /(?:角色扮演|虚构|小说人物|假如|假设|他(?:说|问)|她(?:说|问)|\b(?:in this story|roleplay|hypothetically)\b)/u.test(clause[0])) continue;
    const evidence = concept.evidence.exec(clause[0]) ?? (focus.kind === "plan" && focus.subjects.length
      ? /(?:原定|改成|更正[：:]\s*)(?:是|要|先)|先\S{1,30}再\S/u.exec(clause[0]) : null);
    if (evidence) return { offset: clause.index + evidence.index, specificity: focus.subjects.length };
  }
  return null;
}

export function historyFocusQuery(focus: HistoryFocus): HistorySearchQuery {
  const terms = [...concepts[focus.kind].terms];
  return {
    phrase: "",
    anchors: [],
    terms,
    requiredTerms: focus.subjects,
    longTerms: terms.filter(term => term.length >= 3),
    shortTerms: terms.filter(term => term.length < 3),
  };
}
