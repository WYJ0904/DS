import { videoSourceFormat, type ChatVideoSourceFormat } from "../server/contracts/ds-video";

export type BrowserVideoFormat = ChatVideoSourceFormat;

const signatureScanBytes = 1024;
const nodeLimit = 256;

const fourcc = (view: DataView, offset: number) =>
  String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));

interface IsoBox { type: string; start: number; end: number }

function isoBox(view: DataView, offset: number, limit: number): IsoBox | null {
  if (offset + 8 > limit) return null;
  let bytes = view.getUint32(offset);
  const type = fourcc(view, offset + 4);
  let head = 8;
  if (bytes === 1) {
    if (offset + 16 > limit) return null;
    const large = view.getBigUint64(offset + 8);
    if (large > BigInt(limit - offset)) return null;
    bytes = Number(large);
    head = 16;
  }
  if (bytes === 0) bytes = limit - offset;
  return bytes >= head && offset + bytes <= limit ? { type, start: offset + head, end: offset + bytes } : null;
}


function ebmlInt(view: DataView, start: number, end: number, keepMarker: boolean) {
  if (start >= end) return null;
  const initial = view.getUint8(start);
  let marker = 0x80;
  let count = 1;
  while (count <= 8 && !(initial & marker)) {
    marker >>= 1;
    count++;
  }
  if (count > (keepMarker ? 4 : 8) || start + count > end) return null;
  let value = BigInt(keepMarker ? initial : initial & (marker - 1));
  for (let index = 1; index < count; index++) value = (value << 8n) | BigInt(view.getUint8(start + index));
  const unknown = !keepMarker && value === (1n << BigInt(7 * count)) - 1n;
  return { next: start + count, value, unknown };
}

interface EbmlNode { id: number; start: number; end: number; unknown: boolean }

function ebmlNode(view: DataView, offset: number, end: number): EbmlNode | null {
  const id = ebmlInt(view, offset, end, true);
  const size = id && ebmlInt(view, id.next, end, false);
  if (!id || !size || (!size.unknown && size.value > BigInt(end - size.next))) return null;
  return { id: Number(id.value), start: size.next, end: size.unknown ? end : size.next + Number(size.value), unknown: size.unknown };
}

function ebmlChildren(view: DataView, from: number, end: number): EbmlNode[] | null {
  const children: EbmlNode[] = [];
  for (let offset = from; offset < end; ) {
    const node = ebmlNode(view, offset, end);
    if (!node || children.length === nodeLimit) return null;
    children.push(node);
    offset = node.end;
  }
  return children;
}

function webmDocType(view: DataView) {
  const head = ebmlNode(view, 0, view.byteLength);
  if (!head || head.id !== 0x1a45dfa3 || head.unknown) return false;
  const kind = ebmlChildren(view, head.start, head.end)?.find(node => node.id === 0x4282);
  return Boolean(kind && kind.end - kind.start === 4 && fourcc(view, kind.start) === "webm");
}


export async function identifyBrowserVideo(file: File): Promise<BrowserVideoFormat | null> {
  const name = videoSourceFormat(file.name);
  if (!name) return null;
  const header = new DataView(await file.slice(0, signatureScanBytes).arrayBuffer());
  if (name === "webm") return webmDocType(header) ? name : null;
  if (header.byteLength < 8) return null;
  const kind = fourcc(header, 4);
  if (kind === "ftyp") {
    const declared = isoBox(header, 0, header.byteLength);
    if (!declared || declared.end - declared.start < 8) return null;
    const major = fourcc(header, declared.start);
    return (major === "qt  ") === (name === "mov") ? name : null;
  }
  // Some QuickTime files predate the ftyp box. Native metadata decoding
  // still has to establish that one of those containers holds real video.
  return name === "mov" && (kind === "moov" || kind === "mdat" || kind === "wide") ? name : null;
}
