const requested = new URLSearchParams(location.search).get("lang") || document.documentElement.lang;
export const walletLocale = /^ja(?:-|$)/i.test(requested) ? "ja" : /^en(?:-|$)/i.test(requested) ? "en" : "zh-CN";
export const walletText = (zh: string, en: string, ja: string) =>
  walletLocale === "ja" ? ja : walletLocale === "en" ? en : zh;
