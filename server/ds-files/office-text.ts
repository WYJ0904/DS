import { SaxesParser } from "saxes";
import { proFileLimits } from "../contracts/ds-files";
import { GenerationError } from "../ds-chat/providers";
import { boundedBuffer } from "./deepseek";
import { readOfficeParts, type OfficeFileFormat } from "./formats";

interface Element {
  name: string;
  attributes: Record<string, string>;
  children: (Element | string)[];
}

const invalid = () => new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);
const limit = () => new GenerationError("FILE_PARSE_LIMIT", 413);
const encoder = new TextEncoder();
class Lines {
  readonly values: string[] = [];
  private size = 0;

  push(value: string) {
    this.size += encoder.encode(value).byteLength + 1;
    if (this.size > proFileLimits.extractedBytes) throw limit();
    this.values.push(value);
  }

  text() {
    return this.values.join("\n");
  }
}
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});

function crc32(bytes: Uint8Array) {
  let state = 0xffffffff;
  for (const byte of bytes) state = (state >>> 8) ^ crcTable[(state ^ byte) & 255];
  return (state ^ 0xffffffff) >>> 0;
}

function parseXml(bytes: ArrayBuffer) {
  const view = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  const encoding = view[0] === 0xff && view[1] === 0xfe ? "utf-16le"
    : view[0] === 0xfe && view[1] === 0xff ? "utf-16be" : "utf-8";
  const parser = new SaxesParser();
  let root: Element | undefined;
  let count = 0;
  const stack: Element[] = [];
  parser.on("doctype", () => { throw invalid(); });
  parser.on("error", () => { throw invalid(); });
  parser.on("opentag", tag => {
    if (++count > 45_000 || stack.length >= 48) throw limit();
    const element: Element = { name: tag.name.slice(tag.name.indexOf(":") + 1), attributes: tag.attributes, children: [] };
    if (stack.length) stack[stack.length - 1].children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on("closetag", () => { stack.pop(); });
  const textPart = (value: string) => { stack.at(-1)?.children.push(value); };
  parser.on("text", textPart);
  parser.on("cdata", textPart);
  parser.write(new TextDecoder(encoding, { fatal: true, ignoreBOM: false }).decode(bytes)).close();
  if (!root) throw invalid();
  return root;
}

function children(node: Element, name?: string) {
  return node.children.filter((entry): entry is Element => typeof entry !== "string" && (name === undefined || entry.name === name));
}

function all(node: Element, name: string): Element[] {
  const found: Element[] = [];
  function walk(current: Element) {
    for (const child of children(current)) {
      if (child.name === name) found.push(child);
      else walk(child);
    }
  }
  walk(node);
  return found;
}

function text(node: Element | undefined): string {
  return node?.children.map(child => typeof child === "string" ? child : text(child)).join("") ?? "";
}

function paragraph(node: Element) {
  const pieces: string[] = [];
  function walk(current: Element) {
    if (current.name === "t") pieces.push(text(current));
    else if (current.name === "tab") pieces.push("\t");
    else if (current.name === "br") pieces.push(Object.entries(current.attributes)
      .some(([key, value]) => (key === "w:type" || key === "type") && value === "page") ? "\n[显式分页]\n" : "\n");
    else for (const child of children(current)) walk(child);
  }
  walk(node);
  return pieces.join("").trim();
}

function appendBlocks(node: Element, lines: Lines) {
  for (const child of children(node)) {
    if (child.name === "p") {
      const value = paragraph(child);
      if (value) lines.push(value);
    } else if (child.name === "tbl") {
      for (const row of children(child, "tr")) {
        const cells = children(row, "tc").map(cell => {
          const blocks = new Lines();
          appendBlocks(cell, blocks);
          return blocks.text();
        });
        if (cells.some(Boolean)) lines.push("表格行 " + JSON.stringify(cells));
      }
    } else appendBlocks(child, lines);
  }
}

type XmlPart = (path: string, name: string, optional?: boolean) => Promise<Element | null>;

function relationshipId(node: Element) {
  return Object.entries(node.attributes).find(([key]) => key.endsWith(":id"))?.[1];
}

async function linkedParts(read: XmlPart, base: string, main: string, expected: "worksheet" | "slide") {
  const root = await read(base + "/_rels/" + main + ".xml.rels", "Relationships");
  const links = new Map<string, string>();
  const allowed = expected === "slide" ? /^ppt\/slides\/[^/]+\.xml$/u : /^xl\/worksheets\/[^/]+\.xml$/u;
  for (const { attributes } of children(root!, "Relationship")) {
    if (!attributes.Type?.endsWith("/" + expected)) continue;
    const { Id, Target, TargetMode } = attributes;
    if (!Id || !Target || TargetMode === "External" || links.has(Id) || /[:?#\\]/u.test(Target)) throw invalid();
    const path = Target.startsWith("/") ? Target.slice(1) : base + "/" + Target;
    if (!allowed.test(path) || path.split("/").includes("..")) throw invalid();
    links.set(Id, path);
  }
  return links;
}

function columnNumber(ref: string, row: number) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(ref);
  if (!match || Number(match[2]) !== row) throw invalid();
  let value = 0;
  for (const char of match[1]) value = value * 26 + char.charCodeAt(0) - 64;
  if (value > 256) throw limit();
  return value;
}

function cellText(cell: Element, strings: readonly string[]) {
  if (cell.attributes.t === "inlineStr") return all(cell, "t").map(text).join("");
  const value = children(cell, "v")[0];
  if (!value) return children(cell, "f").length ? "[无缓存的公式结果]" : "";
  if (cell.attributes.t !== "s") return text(value);
  const index = text(value).trim();
  if (!/^\d{1,6}$/u.test(index) || Number(index) >= strings.length) throw invalid();
  return strings[Number(index)];
}

async function spreadsheet(read: XmlPart) {
  const workbook = (await read("xl/workbook.xml", "workbook"))!;
  const refs = all(workbook, "sheet");
  if (!refs.length) throw invalid();
  if (refs.length > 30) throw limit();
  const links = await linkedParts(read, "xl", "workbook", "worksheet");
  const shared = await read("xl/sharedStrings.xml", "sst", true);
  const strings = shared ? children(shared, "si").map(entry => all(entry, "t").map(text).join("")) : [];
  const lines = new Lines();
  let previousCells = 0;
  let nonempty = false;
  for (const sheet of refs) {
    const path = links.get(relationshipId(sheet) ?? "");
    if (!path || !sheet.attributes.name) throw invalid();
    const xml = (await read(path, "worksheet"))!;
    lines.push("工作表 " + sheet.attributes.name);
    let rowIndex = 0;
    for (const row of all(xml, "row")) {
      const targetRow = row.attributes.r === undefined ? rowIndex + 1 : Number(row.attributes.r);
      if (!Number.isSafeInteger(targetRow) || targetRow <= rowIndex || targetRow > 1_048_576) throw invalid();
      rowIndex = targetRow;
      let col = 0;
      let rowBytes = 0;
      const values: string[] = [];
      const cells = children(row, "c");
      previousCells += cells.length;
      if (previousCells > 12_000) throw limit();
      for (const cell of cells) {
        const targetColumn = cell.attributes.r ? columnNumber(cell.attributes.r, rowIndex) : col + 1;
        if (targetColumn <= col) throw invalid();
        if (targetColumn > 256) throw limit();
        while (values.length < targetColumn - 1) values.push("");
        const value = cellText(cell, strings);
        rowBytes += encoder.encode(value).byteLength;
        if (rowBytes > proFileLimits.extractedBytes) throw limit();
        values.push(value);
        col = targetColumn;
      }
      if (values.some(Boolean)) {
        nonempty = true;
        lines.push("第 " + rowIndex + " 行 " + JSON.stringify(values));
      }
    }
  }
  return nonempty ? lines.text() : "";
}

async function slides(read: XmlPart) {
  const presentation = (await read("ppt/presentation.xml", "presentation"))!;
  const refs = all(presentation, "sldId");
  if (!refs.length) throw invalid();
  if (refs.length > 60) throw limit();
  const links = await linkedParts(read, "ppt", "presentation", "slide");
  const lines = new Lines();
  let nonempty = false;
  for (const [index, ref] of refs.entries()) {
    const path = links.get(relationshipId(ref) ?? "");
    if (!path) throw invalid();
    const slide = (await read(path, "sld"))!;
    const blocks = new Lines();
    appendBlocks(slide, blocks);
    if (blocks.values.length) nonempty = true;
    lines.push("幻灯片 " + (index + 1));
    for (const line of blocks.values) lines.push(line);
  }
  return nonempty ? lines.text() : "";
}

export async function extractOfficeText(format: OfficeFileFormat, content: ArrayBuffer, signal: AbortSignal) {
  const index = readOfficeParts(format, content);
  if (!index) throw invalid();
  let xmlBytes = 0;
  const read: XmlPart = async (path, name, optional) => {
    signal.throwIfAborted();
    const part = index.get(path);
    if (!part) {
      if (optional) return null;
      throw invalid();
    }
    xmlBytes += part.expanded;
    if (part.expanded > 2 * 1024 * 1024 || xmlBytes > 8 * 1024 * 1024) throw limit();
    const stored = content.slice(part.start, part.start + part.compressed);
    const bytes = part.method === 0 ? stored
      : await boundedBuffer(new Blob([stored]).stream().pipeThrough(new DecompressionStream("deflate-raw")), part.expanded)
        .catch((error: unknown) => { if (error instanceof GenerationError && error.code === "FILE_LIMIT") throw limit(); throw invalid(); });
    if (bytes.byteLength !== part.expanded || crc32(new Uint8Array(bytes)) !== part.crc) throw invalid();
    const root = parseXml(bytes);
    if (root.name !== name) throw invalid();
    return root;
  };
  if (format === "xlsx") return spreadsheet(read);
  if (format === "pptx") return slides(read);
  const document = (await read("word/document.xml", "document"))!;
  const body = children(document, "body")[0];
  if (!body) throw invalid();
  const lines = new Lines();
  appendBlocks(body, lines);
  return lines.text();
}
