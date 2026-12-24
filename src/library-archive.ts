import type { LibraryFile } from "../server/contracts/ds-library";
import { downloadLibraryFile } from "./library-api";

const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
  let value = initial;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

async function checksum(blob: Blob, signal: AbortSignal) {
  let crc = 0xffffffff;
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) return (crc ^ 0xffffffff) >>> 0;
      for (const byte of next.value) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

interface ArchiveEntry {
  name: string;
  blob: Blob;
  time: Date;
}

export async function buildArchive(entries: AsyncIterable<ArchiveEntry>, signal: AbortSignal) {
  const records: BlobPart[] = [];
  const directory: BlobPart[] = [];
  const used = new Set<string>();
  const encode = new TextEncoder();
  let offset = 0;
  let directoryBytes = 0;
  const maxZip32 = 0xffffffff;
  for await (const { name: entryName, blob, time } of entries) {
    signal.throwIfAborted();
    const lastDot = entryName.lastIndexOf(".");
    const stem = lastDot > 0 ? entryName.slice(0, lastDot) : entryName;
    const suffix = lastDot > 0 ? entryName.slice(lastDot) : "";
    let unique = entryName;
    for (let counter = 2; used.has(unique.toLowerCase()); counter++) unique = stem + " (" + counter + ")" + suffix;
    used.add(unique.toLowerCase());
    const name = encode.encode(unique);
    if (used.size >= 0xffff || offset + directoryBytes + blob.size + 98 + name.length * 2 >= maxZip32) {
      throw new Error("ZIP32_ARCHIVE_LIMIT");
    }
    const crc = await checksum(blob, signal);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    const dosTime = (time.getHours() << 11) | (time.getMinutes() << 5) | Math.floor(time.getSeconds() / 2);
    const dosDate = (Math.max(0, Math.min(127, time.getFullYear() - 1980)) << 9) | ((time.getMonth() + 1) << 5) | time.getDate();
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, name.length, true);
    records.push(local.buffer, name, blob);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer, 6, 26).set(new Uint8Array(local.buffer, 4, 26));
    central.setUint32(42, offset, true);
    directory.push(central.buffer, name);
    directoryBytes += 46 + name.length;
    offset += 30 + name.length + blob.size;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, used.size, true);
  end.setUint16(10, used.size, true);
  end.setUint32(12, directoryBytes, true);
  end.setUint32(16, offset, true);
  return new Blob([...records, ...directory, end.buffer], { type: "application/zip" });
}

export async function buildLibraryArchive(context: string, files: readonly LibraryFile[], signal: AbortSignal) {
  if (files.length >= 0xffff || files.reduce((bytes, file) => bytes + file.bytes + 512, 22) >= 0xffffffff) {
    throw new Error("ZIP32_ARCHIVE_LIMIT");
  }
  async function* entries() {
    for (const file of files) {
      yield { name: file.name, time: new Date(file.savedAt * 1000), blob: await downloadLibraryFile(context, file.id, signal) };
    }
  }
  return buildArchive(entries(), signal);
}
