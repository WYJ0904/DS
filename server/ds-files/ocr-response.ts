import type { UnifiedAttachmentResult } from "./unified-results";

export type OcrPage = Extract<UnifiedAttachmentResult, { mode: "ocr" }>["pages"][number];
const whitespace = (character: string) => character === " " || character === "\t" || character === "\r" || character === "\n";
// Only one JSON element is decoded at a time. The guard covers one malformed
// element's decode working set on Workers, independently of document size.
const elementWorkingBytes = 16 * 1024 * 1024;

class OcrJson {
  private readonly reader: ReadableStreamDefaultReader<string>;
  private value = "";
  private offset = 0;
  private done = false;

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true })).getReader();
  }

  private async available() {
    while (this.offset === this.value.length && !this.done) {
      const next = await this.reader.read();
      this.done = next.done;
      this.value = next.value ?? "";
      this.offset = 0;
    }
    return !this.done;
  }

  async next() {
    while (await this.available()) {
      while (this.offset < this.value.length && whitespace(this.value[this.offset])) this.offset++;
      if (this.offset < this.value.length) return this.value[this.offset];
    }
    return undefined;
  }

  async accept(expected: string) {
    if (await this.next() !== expected) return false;
    this.offset++;
    return true;
  }

  async expect(expected: string) {
    if (!await this.accept(expected)) throw new Error("Malformed OCR JSON");
  }

  async element(): Promise<unknown> {
    const first = await this.next();
    if (first === undefined) throw new Error("Missing OCR JSON element");
    const primitive = first !== "{" && first !== "[" && first !== '"';
    let quoted = false;
    let escaped = false;
    let depth = 0;
    let complete = false;
    let size = 0;
    const pieces: string[] = [];
    while (await this.available()) {
      const from = this.offset;
      while (this.offset < this.value.length) {
        const character = this.value[this.offset];
        if (primitive && (whitespace(character) || character === "," || character === "}" || character === "]")) {
          complete = true;
          break;
        }
        this.offset++;
        if (quoted) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') { quoted = false; if (!depth) complete = true; }
        } else if (character === '"') {
          quoted = true;
        } else if (character === "{" || character === "[") {
          depth++;
        } else if (character === "}" || character === "]") {
          depth--;
          if (!depth) complete = true;
        }
        if (complete) break;
      }
      size += this.offset - from;
      if (size * 2 > elementWorkingBytes) throw new Error("OCR JSON element working set exceeds Worker memory budget");
      pieces.push(this.value.slice(from, this.offset));
      if (complete) return JSON.parse(pieces.join("")) as unknown;
    }
    if (primitive) return JSON.parse(pieces.join("")) as unknown;
    throw new Error("Truncated OCR JSON");
  }

  async close() {
    await this.reader.cancel().catch(() => undefined);
    this.reader.releaseLock();
  }
}

export async function readOcrResponse(body: ReadableStream<Uint8Array> | null, maxPages: number,
  onPage: (page: unknown, index: number) => Promise<void>) {
  if (!body) throw new Error("Missing OCR JSON body");
  const json = new OcrJson(body);
  const fields = new Map<string, unknown>();
  let pageCount = 0;
  try {
    await json.expect("{");
    if (!await json.accept("}")) {
      do {
        const name = await json.element();
        if (typeof name !== "string" || fields.has(name)) throw new Error("Invalid OCR JSON field");
        await json.expect(":");
        if (name !== "pages") {
          fields.set(name, await json.element());
        } else {
          fields.set(name, null);
          await json.expect("[");
          if (!await json.accept("]")) {
            do {
              if (pageCount >= maxPages) throw new Error("OCR page count exceeds supplier contract");
              await onPage(await json.element(), pageCount++);
            } while (await json.accept(","));
            await json.expect("]");
          }
        }
      } while (await json.accept(","));
      await json.expect("}");
    }
    if (await json.next() !== undefined) throw new Error("Trailing OCR JSON");
    return { fields, pageCount };
  } finally {
    await json.close();
  }
}
