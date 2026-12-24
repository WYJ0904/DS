import { GenerationError } from "../ds-chat/providers";
import type { ChatFileSource } from "./source";
import { cachedRanges } from "./staged-office";

const endOfChain = 0xfffffffe;
const utf16 = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: false });
const invalid = () => new GenerationError("FILE_FORMAT_UNSUPPORTED", 415);

// Read the CFB DIFAT and directory through bounded R2 ranges. Nothing in the
// document streams, such as VBA, is opened or executed by the Worker.
export async function validateStagedCompound(source: ChatFileSource, required: readonly string[], signal?: AbortSignal) {
  if (source.bytes < 1536) throw invalid();
  const archive = cachedRanges(source, signal);
  async function range(offset: number, size: number) {
    signal?.throwIfAborted();
    const data = await archive.read(offset, size);
    if (data.byteLength !== size) throw invalid();
    return new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  const header = await range(0, 512);
  const version = header.getUint16(26, true);
  const shift = header.getUint16(30, true);
  if (header.getBigUint64(0) !== 0xd0cf11e0a1b11ae1n || header.getUint16(28, true) !== 0xfffe
    || header.getUint16(32, true) !== 6 || (version !== 3 || shift !== 9) && (version !== 4 || shift !== 12)) throw invalid();
  const blockSize = 1 << shift;
  const sectors = source.bytes / blockSize - 1;
  const width = blockSize / 4;
  const fatCount = header.getUint32(44, true);
  const difatCount = header.getUint32(72, true);
  if (!Number.isInteger(sectors) || sectors < 2 || !fatCount || fatCount > sectors
    || fatCount * width < sectors || difatCount !== Math.ceil(Math.max(0, fatCount - 109) / (width - 1))) throw invalid();

  const allocated = new Set<number>();
  function claim(id: number) {
    if (id >= sectors || allocated.has(id)) throw invalid();
    allocated.add(id);
  }
  const fats: number[] = [];
  function addFat(id: number) {
    claim(id);
    fats.push(id);
  }
  const sectorView = (id: number) => range((id + 1) * blockSize, blockSize);
  for (let index = 0; index < Math.min(109, fatCount); index++) addFat(header.getUint32(76 + 4 * index, true));
  let nextDifat = header.getUint32(68, true);
  for (let index = 0; index < difatCount; index++) {
    claim(nextDifat);
    const view = await sectorView(nextDifat);
    for (let part = 0; part < width - 1 && fats.length < fatCount; part++) addFat(view.getUint32(part * 4, true));
    nextDifat = view.getUint32(blockSize - 4, true);
  }
  if (fats.length !== fatCount || difatCount > 0 && nextDifat !== endOfChain) throw invalid();

  let sector = header.getUint32(48, true);
  let rootBytes = 0;
  let root = false, miniStream = false, normalStream = false;
  while (sector !== endOfChain) {
    claim(sector);
    const page = await sectorView(sector);
    for (let offset = 0; offset < blockSize; offset += 128) {
      const type = page.getUint8(offset + 66);
      if (type !== 2 && type !== 5) continue;
      const nameBytes = page.getUint16(offset + 64, true);
      if (nameBytes < 2 || nameBytes > 64 || nameBytes % 2 || page.getUint16(offset + nameBytes - 2, true) !== 0) throw invalid();
      const name = utf16.decode(new Uint8Array(page.buffer, page.byteOffset + offset, nameBytes - 2));
      const bytes = page.getBigUint64(offset + 120, true);
      const first = page.getUint32(offset + 116, true);
      if (type === 5 && name === "Root Entry") {
        root = true;
        if (first < sectors && bytes <= BigInt(source.bytes)) rootBytes = Number(bytes);
      }
      if (type === 2 && required.includes(name) && bytes > 0n) {
        if (bytes < 4096n) miniStream ||= first < source.bytes / 64;
        else normalStream ||= first < sectors && bytes <= BigInt(source.bytes);
      }
    }
    const fat = fats[Math.floor(sector / width)];
    if (fat === undefined) throw invalid();
    const next = await range((fat + 1) * blockSize + (sector % width) * 4, 4);
    sector = next.getUint32(0, true);
  }
  if (!root || !(normalStream || miniStream && rootBytes > 0 && header.getUint32(60, true) < sectors
    && header.getUint32(64, true) > 0)) throw invalid();
}
