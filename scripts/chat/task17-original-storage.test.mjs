import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const mib = 1024 * 1024;
const repository = fileURLToPath(new URL("../../", import.meta.url));
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function pngChunk(type, body) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length);
  header.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body, crc32(header.subarray(4))));
  return [header, body, crc];
}

function syntheticImage() {
  const text = Buffer.alloc(2 * mib, 0x61);
  text.write("Synthetic\0");
  return Buffer.concat([signature, ...pngChunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    ...pngChunk("tEXt", text), ...pngChunk("IDAT", deflateSync(Buffer.from([0, 0x42, 0x68, 0xa0, 0xff]))), ...pngChunk("IEND", Buffer.alloc(0))]);
}

test("compiled Workerd encrypts private R2 originals, streams their hash, and never publishes failed writes", { timeout: 35_000 }, async t => {
  const image = syntheticImage();
  const sha256 = createHash("sha256").update(image).digest("hex");
  const { outputFiles } = await build({ bundle: true, write: false, format: "esm", platform: "browser", stdin: {
    resolveDir: repository, loader: "ts", contents: `
      import { OriginalImageError, privateOriginalReader, readHistoricalOriginal, saveHistoricalOriginal } from "./server/ds-history-import/original-storage";
      export default {
        async fetch(request: Request, env: Parameters<typeof privateOriginalReader>[0]) {
          const storage = privateOriginalReader(env)!;
          const [operation, key] = new URL(request.url).pathname.slice(1).split("/");
          const objectKey = "synthetic/v1/" + key;
          if (operation === "download") return readHistoricalOriginal(storage, {
            objectKey, bytes: ${image.length}, sha256: ${JSON.stringify(sha256)}, name: "fixture.png", mime: "image/png",
          });
          if (operation === "object") {
            const object = await storage.bucket.get(objectKey, { range: { offset: 0, length: 16 } });
            return object ? Response.json({ size: object.size, encoding: object.customMetadata?.encoding,
              prefix: new Uint8Array(await object.arrayBuffer()).toHex() }) : new Response(null, { status: 404 });
          }
          let interrupted = false;
          const source = operation === "interrupt" ? new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull(controller) {
              if (interrupted) controller.error(new Error("synthetic source interruption"));
              else { interrupted = true; controller.enqueue(new Uint8Array(${mib})); }
            },
          }) : request.body!;
          const bytes = operation === "interrupt" ? ${2 * mib} : Number(request.headers.get("Content-Length"));
          try {
            return Response.json({ sha256: await saveHistoricalOriginal(storage, { objectKey, bytes }, "png", source) });
          } catch (error) {
            if (error instanceof OriginalImageError) return new Response(null, { status: 422 });
            if (error instanceof Error && error.message === "synthetic source interruption") return new Response(null, { status: 409 });
            throw error;
          }
        },
      };
    `,
  } });
  const outbound = [];
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: "2026-11-18", cf: false,
    r2Buckets: ["DS_HISTORY_IMPORT_ORIGINAL_BUCKET"],
    bindings: { DS_HISTORY_IMPORT_ORIGINAL_KEY: randomBytes(32).toString("base64url") },
    outboundService(request) { outbound.push(request.url); return new Response(null, { status: 503 }); },
  }));
  t.after(() => runtime.dispose());
  const call = (path, method = "GET", body) => runtime.dispatchFetch(`https://synthetic-original.example.test/${path}`, {
    method, body, headers: body ? { "Content-Length": String(body.length) } : {},
  });

  const saved = await call("save/ready", "POST", image);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { sha256 });
  const encrypted = await (await call("object/ready")).json();
  assert.equal(encrypted.size, image.length + 3 * (12 + 16));
  assert.equal(encrypted.encoding, "history-original-aesgcm-v1");
  assert.ok(!encrypted.prefix.startsWith(signature.toString("hex")));
  const restored = await call("download/ready");
  assert.equal(restored.status, 200);
  assert.equal(restored.headers.get("content-type"), "image/png");
  assert.equal(restored.headers.get("x-content-sha256"), sha256);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), image);

  const malformed = Buffer.concat([image, Buffer.from("unexpected trailing synthetic bytes")]);
  assert.equal((await call("save/invalid", "POST", malformed)).status, 422);
  assert.equal((await call("object/invalid")).status, 404);
  assert.equal((await call("interrupt/partial", "POST")).status, 409);
  assert.equal((await call("object/partial")).status, 404);
  assert.deepEqual(outbound, []);
});
