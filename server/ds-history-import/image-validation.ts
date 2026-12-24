export const historicalImageMimes = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
} as const;

export type HistoricalImageFormat = keyof typeof historicalImageMimes;
export type HistoricalImageMime = (typeof historicalImageMimes)[HistoricalImageFormat];

const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes);

export function historicalImageName(filename: string) {
  const name = filename.normalize("NFC").trim();
  const format = name.slice(name.lastIndexOf(".") + 1).toLowerCase() as HistoricalImageFormat;
  if (!name || /[\uD800-\uDFFF]/u.test(name) || [...name].length > 120 || !name.includes(".")
    || /[/\\\u202a-\u202e\u2066-\u2069]/u.test(name)
    || [...name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    || !Object.hasOwn(historicalImageMimes, format)) return null;
  return { name, format, mime: historicalImageMimes[format] };
}

function imageSize(width: number, height: number) {
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 ? { width, height } : null;
}

function jpegHeader(bytes: Uint8Array, view: DataView) {
  if (bytes.length < 17 || view.getUint16(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || !marker || marker === 0xda) return null;
    const size = view.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return size >= 8 ? imageSize(view.getUint16(offset + 5), view.getUint16(offset + 3)) : null;
    }
    offset += size;
  }
  return null;
}

function webpHeader(bytes: Uint8Array, view: DataView, length: number) {
  if (bytes.length < 26 || ascii(bytes.subarray(0, 4)) !== "RIFF" || ascii(bytes.subarray(8, 12)) !== "WEBP"
    || view.getUint32(4, true) !== length - 8 || view.getUint32(16, true) > length - 20) return null;
  const codec = ascii(bytes.subarray(12, 16));
  if (codec === "VP8L") {
    const bits = view.getUint32(21, true);
    return bytes[20] === 0x2f ? imageSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1) : null;
  }
  if (bytes.length < 30) return null;
  if (codec === "VP8X") {
    const dimension = (i: number) => 1 + bytes[i] + (bytes[i + 1] << 8) + (bytes[i + 2] << 16);
    return view.getUint32(16, true) === 10 ? imageSize(dimension(24), dimension(27)) : null;
  }
  return codec === "VP8 " && bytes[23] === 0x9d && view.getUint16(24) === 0x012a
    ? imageSize(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff) : null;
}

export function historicalImageSize(format: HistoricalImageFormat, length: number, head: Uint8Array, tail: Uint8Array) {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (format === "png") return length >= 45 && head.length >= 24 && tail.length >= 12
    && view.getBigUint64(0) === 0x89504e470d0a1a0an
    && view.getUint32(8) === 13 && ascii(head.subarray(12, 16)) === "IHDR"
    && tail.subarray(-12, -8).every(value => value === 0) && ascii(tail.subarray(-8, -4)) === "IEND"
    ? imageSize(view.getUint32(16), view.getUint32(20)) : null;
  if (format === "jpeg" || format === "jpg") return tail.at(-2) === 0xff && tail.at(-1) === 0xd9
    ? jpegHeader(head, view) : null;
  if (format === "gif") return length >= 14 && head.length >= 10 && /^GIF8[79]a$/u.test(ascii(head.subarray(0, 6)))
    && tail.at(-1) === 0x3b ? imageSize(view.getUint16(6, true), view.getUint16(8, true)) : null;
  return webpHeader(head, view, length);
}

export function validHistoricalImage(format: HistoricalImageFormat, length: number, head: Uint8Array, tail: Uint8Array) {
  return Boolean(historicalImageSize(format, length, head, tail));
}
