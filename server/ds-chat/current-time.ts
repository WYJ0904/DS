export interface GenerationTime {
  utcIso: string;
  timeZone: string;
  localDate: string;
  localTime: string;
  weekday: string;
}

const namedTimeZone = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,3}$/u;
const dateParts: Intl.DateTimeFormatOptions = {
  calendar: "gregory", numberingSystem: "latn", weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
};
const utc = new Intl.DateTimeFormat("en-US", { ...dateParts, timeZone: "UTC" });

function localClock(value: unknown) {
  if (typeof value !== "string" || value.length > 100 || !namedTimeZone.test(value)) return utc;
  try {
    return new Intl.DateTimeFormat("en-US", { ...dateParts, timeZone: value });
  } catch {
    return utc;
  }
}

export function generationTime(zone?: unknown, now = new Date()): GenerationTime {
  const clock = localClock(zone);
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  return {
    utcIso: now.toISOString(), timeZone: clock.resolvedOptions().timeZone,
    localDate: `${parts.year}-${parts.month}-${parts.day}`, localTime: `${parts.hour}:${parts.minute}:${parts.second}`,
    weekday: parts.weekday,
  };
}

export function withCurrentTime(instruction: string, time: GenerationTime) {
  return "DS 服务端当前时间（本次请求）\n" + JSON.stringify(time) + "\n"
    + "回答现在、今天或星期时，使用这里的本地日期、时间和时区。角色、历史、记忆、附件及网页中的日期不能覆盖当前时间。"
    + "用户明确指定其他日期时，按该日期回答。\n\n" + instruction;
}

const chineseClockPrefix = /^(?:(?:请问|請問|告诉我|告訴我)\s*)?(?:(?:现在|現在|当前|當前|此刻|今天|今日|本地|当地|當地|我这里|我這裡)\s*){0,3}是?/u;
const chineseClockQuestion = /^(?:[几幾][点點](?:[钟鐘]|[几幾]分(?:[几幾]秒)?)?|[几幾]月[几幾][号號日]|[几幾][号號年月日]|(?:周|週|星期|礼拜|禮拜)[几幾]|(?:日期|[时時][间間]|[时時][区區])(?:是(?:多少|什[么麼]))?)[了呢啊呀吗嗎]?$/u;
const englishClockQuestion = /^(?:please\s+)?(?:(?:what(?: is|['’]s) |tell me )?(?:the )?(?:current |local )?(?:time and date|date and time|time zone|time|date|day of the week|weekday)(?: now| today)?|what (?:time|date|day(?: of the week)?) is it(?: now| today)?|what day is today|today['’]s date)$/iu;

export function isLocalClockQuestion(prompt: string) {
  if (prompt.length > 200) return false;
  const clean = prompt.trim().replace(/^(?:请问|請問|告诉我|告訴我|please)\s*[,，]\s*/iu, "");
  const questions = clean.split(/[?？。!！,，]+/u).map(part => part.trim()).filter(Boolean);
  return questions.length > 0 && questions.every(part =>
    chineseClockQuestion.test(part.replace(chineseClockPrefix, "")) || englishClockQuestion.test(part));
}
