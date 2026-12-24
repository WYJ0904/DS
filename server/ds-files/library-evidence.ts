import { boundedAttachmentText, readDeepSeekOcrLayout, type UnifiedAttachmentResult } from "./unified-results";
import type { ChatFileSource } from "./source";
import type { OcrPage } from "./ocr-response";

const encoder = new TextEncoder();
const segmentChars = 8_192;

interface Evidence {
  index: number;
  score: number;
  text: string;
}

function rank(question: string) {
  const normalized = (text: string) => text.normalize("NFKC").toLowerCase();
  const explicitPage = question.match(/(?:第\s*(\d+)\s*页|page\s+(\d+))/iu);
  const terms = [...new Set(normalized(question).match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}/gu) ?? [])];
  const han = normalized(question).match(/\p{Script=Han}{2,}/gu) ?? [];
  for (const token of han) {
    const characters = [...token];
    for (let i = 0; i + 1 < characters.length; i++) terms.push(characters[i] + characters[i + 1]);
  }
  const needles = [...new Set(terms)].filter(term => !/^(what|the|which|where|when|with|from|page|this|file|that|about|document)$/u.test(term));
  return (text: string, index: number) => {
    const pagePriority = explicitPage && index === Number(explicitPage[1] ?? explicitPage[2]) - 1 ? 1_000_000 : 0;
    if (!needles.length) return pagePriority;
    const searchable = normalized(text);
    return needles.reduce((score, needle) => score + (searchable.includes(needle) ? needle.length : 0), pagePriority);
  };
}

function retain(candidates: Evidence[], item: Evidence, keep: number) {
  const later = candidates.findIndex(previous => previous.score < item.score);
  if (later === -1 && candidates.length >= keep) return;
  if (later === -1) candidates.push(item);
  else candidates.splice(later, 0, item);
  if (candidates.length > keep) candidates.pop();
}

function present(candidates: Evidence[], budget: number, partial: boolean) {
  let remaining = budget;
  const parts: Evidence[] = [];
  for (const item of candidates) {
    if (remaining <= 0) break;
    const section = boundedAttachmentText(item.text, remaining);
    remaining -= section.bytes + 2;
    parts.push({ ...item, text: section.text });
    partial ||= section.partial;
  }
  return parts.sort((a, b) => a.index - b.index).map(item => item.text).join("\n\n")
    + (partial || parts.length < candidates.length ? "\n[仅提供本次问题相关的文件片段]" : "");
}

export function relevantAttachmentText(result: UnifiedAttachmentResult, question: string, budget: number) {
  const score = rank(question);
  const keep = Math.ceil(budget / segmentChars) * 4;
  const candidates: Evidence[] = [];
  let sections = 0;
  if (result.mode === "ocr") {
    for (const page of result.pages) {
      const content = readDeepSeekOcrLayout(page.text, 0).readable;
      const text = "第 " + (page.index + 1) + " 页\n" + content + (page.partial ? "\n[本页内容不完整]" : "");
      retain(candidates, { index: page.index, score: score(text, page.index), text }, keep);
      sections++;
    }
  } else {
    const content = result.text;
    for (let offset = 0; offset < content.length; offset += segmentChars) {
      const text = content.slice(offset, offset + segmentChars);
      retain(candidates, { index: sections, score: score(text, sections), text }, keep);
      sections++;
    }
  }
  const whole = sections <= candidates.length && candidates.reduce((total, item) => total + encoder.encode(item.text).length + 2, 0) <= budget;
  return present(candidates, budget, !whole || result.partial);
}

export async function relevantOcrPages(pages: AsyncIterable<OcrPage>, question: string, budget: number, partial = false) {
  const score = rank(question);
  const keep = Math.ceil(budget / segmentChars) * 4;
  const candidates: Evidence[] = [];
  let sections = 0;
  for await (const page of pages) {
    const content = readDeepSeekOcrLayout(page.text, 0).readable;
    for (let offset = 0; offset < content.length; offset += segmentChars) {
      const text = "第 " + (page.index + 1) + " 页\n" + content.slice(offset, offset + segmentChars)
        + (page.partial ? "\n[本页内容不完整]" : "");
      retain(candidates, { index: sections++, score: score(text, page.index), text }, keep);
    }
  }
  return present(candidates, budget, partial || sections > candidates.length);
}

export async function relevantSourceText(source: ChatFileSource, question: string, budget: number) {
  const reader = source.stream().pipeThrough(new TextDecoderStream("utf-8", { fatal: true })).getReader();
  const score = rank(question);
  const keep = Math.ceil(budget / segmentChars) * 4;
  const candidates: Evidence[] = [];
  let prefix = "";
  let sections = 0;
  function add(text: string) {
    retain(candidates, { index: sections, score: score(text, sections), text }, keep);
    sections++;
  }
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      const content = prefix + read.value;
      let start = 0;
      while (start + segmentChars <= content.length) {
        let boundary = start + segmentChars;
        const line = content.lastIndexOf("\n", boundary);
        if (line > start + segmentChars / 2) boundary = line + 1;
        const previous = content.charCodeAt(boundary - 1);
        if (previous >= 0xd800 && previous <= 0xdbff) boundary--;
        add(content.slice(start, boundary));
        start = boundary;
      }
      prefix = content.slice(start);
    }
    if (prefix) add(prefix);
  } finally {
    reader.releaseLock();
  }
  return present(candidates, budget, source.bytes > budget || sections > candidates.length);
}
