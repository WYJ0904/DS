import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { crc32 } from "node:zlib";

export const MiB = 1024 * 1024;
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=", "base64");
const text = value => Buffer.from(value,"ascii");

async function paddedFile(path, bytes, prefix, suffix, pad, crcState = null) {
  const file = await open(path, "wx");
  const hash = createHash("sha256");
  let written = 0;
  async function write(content) {
    await file.writeFile(content);
    hash.update(content);
    written += content.length;
  }
  try {
    await write(prefix);
    const chunk = Buffer.alloc(MiB, pad);
    for (let remaining = bytes - prefix.length - suffix.length - (crcState === null ? 0 : 4); remaining > 0;) {
      const part = chunk.subarray(0, Math.min(remaining, chunk.length));
      await write(part);
      if (crcState !== null) crcState = crc32(part, crcState);
      remaining -= part.length;
    }
    if (crcState !== null) {
      const checksum = Buffer.alloc(4);
      checksum.writeUInt32BE(crcState);
      await write(checksum);
    }
    await write(suffix);
  } finally {
    await file.close();
  }
  assert.equal(written, bytes);
  return {path,bytes,hash:hash.digest("base64url")};
}

export function largeImage(path, bytes = 64*MiB) {
  const head = Buffer.alloc(8);
  const type = text("dsTx");
  head.writeUInt32BE(bytes-pixel.length-12);
  type.copy(head,4);
  return paddedFile(path,bytes,Buffer.concat([pixel.subarray(0,-12),head]),pixel.subarray(-12),0x53,crc32(type));
}

export function largePdf(path, bytes = 100*MiB) {
  const start = "%PDF-1.7\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 20 20] /Contents 4 0 R >>\nendobj\n",
  ];
  const offsets = objects.map((_,i)=>start.length+objects.slice(0,i).join("").length);
  offsets.push(start.length+objects.join("").length);
  const streamEnd = "\nendstream\nendobj\n";
  function structure(padding) {
    const prefix = text(start+objects.join("")+"4 0 obj\n<< /Length "+padding+" >>\nstream\n");
    const xref = prefix.length+padding+streamEnd.length;
    const suffix = text(streamEnd+"xref\n0 5\n0000000000 65535 f \n"+
      offsets.map(offset=>String(offset).padStart(10,"0")+" 00000 n \n").join("")+
      "trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n");
    return {prefix,suffix};
  }
  const initial = structure(bytes);
  const {prefix,suffix} = structure(bytes-initial.prefix.length-initial.suffix.length);
  return paddedFile(path,bytes,prefix,suffix,32);
}

export async function receiveDeepSeekUpload(request) {
  const boundary = /boundary=([^;]+)/u.exec(request.headers.get("Content-Type") ?? "")?.[1];
  assert.ok(boundary);
  const suffix = text("\r\n--"+boundary+"--\r\n");
  const reader = request.body.getReader();
  const hash = createHash("sha256");
  let buffer = Buffer.alloc(0);
  let metadata;
  let bytes = 0;
  let total = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      if (done) break;
      total += value.byteLength;
      buffer = Buffer.concat([buffer,Buffer.from(value)]);
      if (!metadata) {
        const file = buffer.indexOf('name="file";');
        const head = file < 0 ? -1 : buffer.indexOf("\r\n\r\n",file);
        if (head < 0) {
          assert.ok(buffer.length < 16_384,"Multipart file header missing");
          continue;
        }
        metadata = buffer.subarray(0,head).toString("utf8");
        buffer = buffer.subarray(head+4);
      }
      if (buffer.length > suffix.length) {
        const available = buffer.length-suffix.length;
        hash.update(buffer.subarray(0,available));
        bytes += available;
        buffer = buffer.subarray(available);
      }
    }
  } finally {
    reader.releaseLock();
  }
  assert.ok(metadata);
  assert.ok(buffer.equals(suffix), "Multipart suffix differs");
  assert.equal(Number(request.headers.get("Content-Length")),total);
  const id = /filename="ds-([0-9a-f-]{36})\.[a-z]+"/u.exec(metadata)?.[1];
  assert.ok(id);
  const purpose = /name="purpose"\r\n\r\n(user_data|text_recognition)\r\n/u.exec(metadata)?.[1];
  assert.ok(purpose);
  assert.match(metadata,/name="expires_after\[seconds\]"\r\n\r\n3600/u);
  return {id,purpose,bytes,hash:hash.digest("base64url")};
}
