import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { withLocalDatabase } from "./local.mjs";
import { rows } from "./migrations.mjs";
import { migratedState, temporaryDirectory } from "./test-database.mjs";

const owner = { userId: fixture.alice, tokenDigest: "A".repeat(43) };
const outsider = { userId: fixture.bob, tokenDigest: "B".repeat(43) };
const syntheticKey = "task15-files-synthetic-key";
const env = {
  DS_ENV: "local", DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_FILES_ENABLED: "true", DS_CHAT_FILE_MODELS: "deepseek-flash",
  DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: randomBytes(32).toString("base64url") } }),
};
const fileEndpoint = "https://api.deepseek.com/files";
const now = () => Math.floor(Date.now() / 1000);
const text = value => new TextEncoder().encode(value).buffer;
const pdf = text("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ZkAAAAASUVORK5CYII=", "base64");
const buffer = bytes => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

async function sourceMergeLock(db) {
  const sandbox = "S".repeat(43);
  const preview = "P".repeat(43);
  const version = "V".repeat(43);
  const job = "J".repeat(43);
  const key = "K".repeat(43);
  await db.batch([
    db.prepare("INSERT INTO ds_account_merge_sandbox VALUES(?)").bind(sandbox),
    db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,
      source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,'current','current',?,'ds_merge_preview_v1',0,unixepoch(),unixepoch(),unixepoch()+600)`)
      .bind(preview, outsider.userId, outsider.tokenDigest, outsider.tokenDigest, fixture.issuer, fixture.bobSubject,
        JSON.stringify([key]), JSON.stringify([key]), version),
    db.prepare(`INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,
      actor_subject,keep_user_id,config_user_id) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .bind(job, preview, version, sandbox, key, outsider.userId, fixture.issuer, fixture.bobSubject, outsider.userId, outsider.userId),
  ]);
  return () => db.prepare("INSERT INTO ds_account_merge_locks(user_id,merge_id) VALUES(?,?)").bind(owner.userId, job).run();
}

async function service() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      loader: "ts", contents: `
        export * from "./server/ds-files/store.ts";
        export * from "./server/ds-files/formats.ts";
        export { uploadDeepSeekFile, findDeepSeekFile } from "./server/ds-files/deepseek.ts";
        export * from "./server/ds-models/store.ts";
        export * from "./server/ds-models/credentials.ts";
        export { beginFilePurge, createConversation, mutateConversation } from "./server/ds-history/store.ts";
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

test("Workerd constructs Files API requests with manual redirects and rejects 3xx without following", async t => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      contents: `
        import { uploadDeepSeekFile, findDeepSeekFile, deleteDeepSeekFile } from "./server/ds-files/deepseek.ts";
        export default {
          async fetch(incoming) {
            const key = "synthetic-" + new URL(incoming.url).pathname.slice(1);
            const data = new TextEncoder().encode("synthetic test file");
            const at = Math.floor(Date.now() / 1000);
            const file = { id: "synthetic", purpose: "user_data", bytes: data.byteLength, format: "txt", dispatchedAt: at };
            const uploaded = await uploadDeepSeekFile(key, file, data.buffer, "text/plain", incoming.signal);
            const found = await findDeepSeekFile(key, file);
            const removed = await deleteDeepSeekFile(key, "file-api-workerd-fixture");
            return Response.json({ uploaded, found, removed });
          },
        };
      `,
    },
    bundle: true, write: false, format: "esm",
  });
  const contacted = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2026-11-18",
    outboundService: async request => {
      const target = new URL(request.url);
      contacted.push([request.method, target.hostname]);
      if (target.hostname !== "api.deepseek.com") return new Response(null, { status: 403 });
      const auth = request.headers.get("Authorization");
      assert.match(auth, /^Bearer synthetic-/u);
      if (auth === "Bearer synthetic-redirect") return Response.redirect("https://synthetic-external.test/collect", 307);
      const at = now();
      const sample = { id: "file-api-workerd-fixture", object: "file", filename: "ds-synthetic.txt",
        bytes: text("synthetic test file").byteLength, purpose: "user_data", created_at: at, expires_at: at + 3600 };
      if (auth === "Bearer synthetic-missing-expiry") delete sample.expires_at;
      if (request.method === "POST") {
        assert.equal(target.pathname, "/files");
        const form = await request.formData();
        assert.deepEqual([...form.keys()], ["purpose", "expires_after[anchor]", "expires_after[seconds]", "file"]);
        assert.equal(form.get("purpose"), "user_data");
        assert.equal(form.get("expires_after[anchor]"), "created_at");
        assert.equal(form.get("expires_after[seconds]"), "3600");
        assert.equal(form.get("file").size, sample.bytes);
        return Response.json(sample);
      }
      if (request.method === "GET") {
        assert.equal(target.pathname, "/files");
        assert.equal(target.searchParams.get("purpose"), "user_data");
        return Response.json({ data: [sample] });
      }
      assert.equal(target.pathname, "/files/" + sample.id);
      return Response.json({ id: auth === "Bearer synthetic-wrong-deletion" ? "file-api-unrelated" : sample.id,
        object: "file", deleted: true });
    },
  }));
  t.after(() => worker.dispose());
  const replay = async path => {
    const before = contacted.length;
    const response = await worker.dispatchFetch("https://unit.test" + path);
    assert.deepEqual(contacted.slice(before), ["POST", "GET", "DELETE"].map(method => [method, "api.deepseek.com"]));
    return response.json();
  };
  const success = await replay("/valid");
  assert.equal(success.uploaded.state, "ready");
  assert.equal(success.uploaded.file.id, success.found.id);
  assert.equal(success.removed, true);
  const rejected = await replay("/redirect");
  assert.deepEqual(rejected, { uploaded: { state: "unknown" }, found: null, removed: false });
  const noExpiry = await replay("/missing-expiry");
  assert.equal(noExpiry.uploaded.state, "delete_pending");
  assert.equal(noExpiry.uploaded.file.expiresAt, null);
  assert.equal((await replay("/wrong-deletion")).removed, false);
});

test("normalized user_data receipts can identify files without weakening owner reconciliation", async t => {
  const { uploadDeepSeekFile, findDeepSeekFile } = await service();
  const created = now();
  const original = text("Controlled synthetic marker");
  const expected = (format, purpose = "user_data") => ({
    id: "normalized-receipt", format, purpose, bytes: original.byteLength, dispatchedAt: created,
  });
  let listing;
  let posted;
  let active;
  t.mock.method(globalThis, "fetch", async (target, options) => {
    assert.equal(options.headers.Authorization, "Bearer " + syntheticKey);
    const url = new URL(target);
    assert.equal(url.origin + url.pathname, fileEndpoint);
    if (options.method === "POST") {
      const file = options.body.get("file");
      assert.equal(file.name, "ds-normalized-receipt." + active.format);
      assert.equal(file.size, original.byteLength);
      assert.equal(options.body.get("purpose"), active.purpose);
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(original));
      return Response.json(posted);
    }
    assert.equal(url.searchParams.get("purpose"), active.purpose);
    return Response.json({ data: listing });
  });
  const response = (file, changes) => ({
    id: "file-api-normalized-test", object: "file", filename: "ds-normalized-receipt." + file.format,
    bytes: original.byteLength, purpose: file.purpose, created_at: created, expires_at: created + 3600, ...changes,
  });
  async function check(file, change, accept) {
    active = file;
    posted = response(file, change);
    listing = [posted];
    const signal = new AbortController().signal;
    const uploaded = await uploadDeepSeekFile(syntheticKey, file, original, "application/octet-stream", signal);
    const found = await findDeepSeekFile(syntheticKey, file);
    if (accept) {
      assert.equal(uploaded.state, "ready");
      assert.deepEqual(found, { id: posted.id, expiresAt: created + 3600 });
      assert.deepEqual(uploaded.file, found);
    } else {
      assert.deepEqual(uploaded, { state: "unknown" });
      assert.equal(found, null);
    }
  }

  await check(expected("txt"), { bytes: 5 }, true);
  await check(expected("xlsx"), { bytes: 2048 }, true);
  for (const format of ["md", "csv", "xls"]) {
    await check(expected(format), { bytes: 128 }, true);
  }
  await check(expected("png"), { bytes: 5 }, false);
  await check(expected("pdf", "text_recognition"), { bytes: 5 }, false);
  await check(expected("docx", "text_recognition"), { bytes: 5 }, false);
  await check(expected("txt", "text_recognition"), { bytes: 5 }, false);
  for (const bytes of [0, -1, 1.25, 8 * 1024 * 1024 + 1, "5", null, undefined]) {
    await check(expected("txt"), { bytes }, false);
  }
  for (const change of [{ id: "forged" }, { object: "unrelated" }, { filename: "another.txt" },
    { purpose: "text_recognition" }, { created_at: created - 61 }, { created_at: created + 901 }]) {
    await check(expected("txt"), { bytes: 5, ...change }, false);
  }
  active = expected("xlsx");
  posted = response(active, { bytes: 512 });
  listing = [posted, { ...posted, id: "file-api-ambiguous" }];
  assert.equal(await findDeepSeekFile(syntheticKey, active), null);
});

function officeZip(names) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const name of names.map(value => Buffer.from(value))) {
    const local = Buffer.alloc(30);
    const record = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(name.length, 26);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(offset, 42);
    locals.push(local, name);
    central.push(record, name);
    offset += local.length + name.length;
  }
  const directory = Buffer.concat(central);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(names.length, 8);
  footer.writeUInt16LE(names.length, 10);
  footer.writeUInt32LE(directory.length, 12);
  footer.writeUInt32LE(offset, 16);
  return buffer(Buffer.concat([...locals, directory, footer]));
}

function compoundOffice(name) {
  const file = Buffer.alloc(11 * 512);
  file.writeUInt32BE(0xd0cf11e0);
  file.writeUInt32BE(0xa1b11ae1, 4);
  file.writeUInt16LE(3, 26);
  file.writeUInt16LE(0xfffe, 28);
  file.writeUInt16LE(9, 30);
  file.writeUInt16LE(6, 32);
  file.writeUInt32LE(1, 44);
  file.writeUInt32LE(0, 48);
  file.writeUInt32LE(1, 76);
  for (const [entry, type, size, sector] of [["Root Entry", 5, 0, 0xfffffffe], [name, 2, 4096, 2]]) {
    const offset = type === 5 ? 512 : 640;
    const bytes = Buffer.from(entry + "\0", "utf16le");
    bytes.copy(file, offset);
    file.writeUInt16LE(bytes.length, offset + 64);
    file[offset + 66] = type;
    file.writeUInt32LE(sector, offset + 116);
    file.writeUInt32LE(size, offset + 120);
  }
  file.writeUInt32LE(0xfffffffe, 1024);
  file.writeUInt32LE(0xfffffffd, 1028);
  for (let index = 2; index < 9; index++) file.writeUInt32LE(index + 1, 1024 + index * 4);
  file.writeUInt32LE(0xfffffffe, 1024 + 9 * 4);
  return buffer(file);
}

test("file format admission inspects bytes and the Office archive type", async () => {
  const storage = await service();
  for (const [filename, data, kind, purpose] of [
    ["天气.pdf", pdf, "document", "text_recognition"],
    ["报告.docx", officeZip(["[Content_Types].xml", "word/document.xml"]), "document", "text_recognition"],
    ["报告.doc", compoundOffice("WordDocument"), "document", "text_recognition"],
    ["简报.pptx", officeZip(["[Content_Types].xml", "ppt/presentation.xml"]), "document", "text_recognition"],
    ["简报.ppt", compoundOffice("PowerPoint Document"), "document", "text_recognition"],
    ["表.xlsx", officeZip(["[Content_Types].xml", "xl/workbook.xml"]), "spreadsheet", "user_data"],
    ["表.xls", compoundOffice("Workbook"), "spreadsheet", "user_data"],
    ["细节.md", text("# 中文😊"), "text", "user_data"],
    ["天气.csv", text("地区,天气\n武汉,下雨"), "text", "user_data"],
    ["图.png", buffer(png), "image", "user_data"],
  ]) {
    const result = storage.detectChatFile(filename, data);
    assert.equal(result.kind, kind);
    assert.equal(result.purpose, purpose);
  }
  for (const [name, data] of [
    ["not.pdf", text("just text")], ["misnamed.docx", officeZip(["[Content_Types].xml", "xl/workbook.xml"])],
    ["traversal.docx", officeZip(["[Content_Types].xml", "word/document.xml", "../escape"])],
    ["not.png", pdf], ["binary.txt", buffer(Buffer.from([0x00, 0x6c, 0xd0]))],
    ["../private.txt", text("sensitive")], ["large.gif", buffer(Buffer.from("GIF89aFFFF000;"))],
  ]) {
    assert.throws(() => storage.detectChatFile(name, data), /FILE_FORMAT_UNSUPPORTED/);
  }
});

test("synthetic native upload, ownership, deduplication, unresolved-charge deletion, and D1 file fences", async t => {
  const [storage, statePath] = await Promise.all([service(), temporaryDirectory(t).then(migratedState)]);
  const modelId = randomUUID();
  const conv = randomUUID();
  const otherConv = randomUUID();
  const remote = new Map();
  let posts = 0;
  let deletes = 0;
  let responseLost = false;
  let missingExpiry = false;
  let refuseDelete = false;
  const firstSeen = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const thirdSeen = Promise.withResolvers();
  const releaseThird = Promise.withResolvers();
  const passthrough = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (typeof url !== "string" || !url.startsWith(fileEndpoint)) return passthrough(url, options);
    assert.equal(options.headers.Authorization, "Bearer " + syntheticKey);
    if (options.method === "POST") {
      posts++;
      assert.deepEqual([...options.body.keys()], ["purpose", "expires_after[anchor]", "expires_after[seconds]", "file"]);
      assert.equal(options.body.get("expires_after[anchor]"), "created_at");
      assert.equal(options.body.get("expires_after[seconds]"), "3600");
      const file = options.body.get("file");
      assert.match(file.name, /^ds-[0-9a-f-]{36}\.(txt|pdf)$/u);
      const receipt = {
        id: "file-api-synthetic-" + posts, object: "file", filename: file.name,
        bytes: file.name.endsWith(".txt") ? file.size + 7 : file.size,
        purpose: options.body.get("purpose"), created_at: now(), expires_at: now() + 3600,
      };
      if (missingExpiry) delete receipt.expires_at;
      remote.set(receipt.id, receipt);
      if (posts === 1) {
        firstSeen.resolve();
        await releaseFirst.promise;
      }
      if (posts === 3) {
        thirdSeen.resolve();
        await releaseThird.promise;
      }
      return responseLost ? new Response("transport outcome unavailable", { status: 504 }) : Response.json(receipt);
    }
    if (options.method === "DELETE") {
      deletes++;
      const id = url.slice(url.lastIndexOf("/") + 1);
      if (refuseDelete || !remote.has(id)) return new Response(null, { status: 503 });
      remote.delete(id);
      return Response.json({ id, object: "file", deleted: true });
    }
    assert.equal(new URL(url).searchParams.get("limit"), "50");
    return Response.json({ data: [...remote.values()] });
  });

  await withLocalDatabase({ statePath }, async db => {
    await seedDatabase(db);
    const encrypted = await storage.encryptCredential(env, "deepseek", syntheticKey);
    await db.batch([
      ...[[owner, fixture.aliceSubject], [outsider, fixture.bobSubject]].map(([actor, subject]) =>
        db.prepare(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)
          VALUES(?,?,?,?,?,unixepoch(),unixepoch()+1800)`).bind(actor.tokenDigest, actor.userId, fixture.issuer, subject, actor.tokenDigest)),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(owner.userId),
      db.prepare(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES('deepseek','Synthetic','enabled',?,?,1,1,1,?,unixepoch())`).bind(encrypted.ciphertext, encrypted.nonce, randomUUID()),
      db.prepare(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)
        VALUES(?,'deepseek','deepseek-flash','Synthetic','all',0,?,?)`).bind(modelId, randomBytes(32).toString("base64url"), randomUUID()),
    ]);
    for (const [actor, id] of [[owner, conv], [outsider, otherConv]]) await storage.createConversation(db, actor, id, "general");
    const model = await storage.resolveChatModel(db, env, owner, modelId);
    assert.ok(model);
    const upload = (actor, conversationId, id, filename, data, settings = env) => storage.uploadConversationFile(
      db, actor, settings, model, conversationId, id, filename, data, new AbortController().signal);
    const sourceId = randomUUID();
    await assert.rejects(() => upload(outsider, otherConv, randomUUID(), "a.txt", text("foo")), /FILE_DISABLED/);
    await assert.rejects(() => upload(owner, conv, randomUUID(), "a.txt", text("foo"),
      { ...env, DS_ENV: "production" }), /FILE_DISABLED/);
    const running = upload(owner, conv, sourceId, "我的文件.txt", text("合成资料😊"));
    try {
      await Promise.race([firstSeen.promise, running]);
      const whileUploading = await upload(owner, conv, randomUUID(), "我的文件.txt", text("合成资料😊"));
      assert.equal(whileUploading.file.id, sourceId);
      assert.equal(whileUploading.file.status, "processing");
      assert.equal(whileUploading.duplicate, true);
    } finally {
      releaseFirst.resolve();
    }
    const first = await running;
    assert.equal(first.file.status, "ready");
    assert.equal(first.file.bytes, text("合成资料😊").byteLength);
    assert.equal(first.file.billingStatus, "not_separately_billed");
    assert.equal(posts, 1);
    assert.ok(!JSON.stringify(first).includes("file-api-"));
    assert.equal((await upload(owner, conv, sourceId, "我的文件.txt", text("合成资料😊"))).duplicate, true);
    assert.equal((await upload(owner, conv, randomUUID(), "另一个名字.txt", text("合成资料😊"))).file.id, sourceId);
    await assert.rejects(() => upload(owner, conv, sourceId, "我的文件.txt", text("changed")), /IDEMPOTENCY_CONFLICT/);
    assert.equal(posts, 1);
    await assert.rejects(() => storage.resolveFileInputs(db, outsider, model, conv, [sourceId]), /FILE_UNAVAILABLE/);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, model, conv, ["file-api-synthetic-1"]), /FILE_UNAVAILABLE/);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, { ...model, credentialRevision: 2 }, conv, [sourceId]), /FILE_UNAVAILABLE/);
    assert.deepEqual((await storage.resolveFileInputs(db, owner, model, conv, [sourceId])).providerIds, ["file-api-synthetic-1"]);
    await assert.rejects(() => db.prepare("DELETE FROM conversations WHERE id=?").bind(conv).run(), /DS_FILE_DELETE_PENDING/);
    const archived = await storage.mutateConversation(db, owner, conv, 1, { action: "archive" });
    assert.equal((await storage.listConversationFiles(db, owner, conv))[0].status, "ready");
    await assert.rejects(() => storage.resolveFileInputs(db, owner, model, conv, [sourceId]), /FILE_UNAVAILABLE/);
    await assert.rejects(() => upload(owner, conv, randomUUID(), "archive.txt", text("archived")), /HISTORY_READ_ONLY/);
    const unarchived = await storage.mutateConversation(db, owner, conv, archived.revision, { action: "unarchive" });
    const removedFromHistory = await storage.mutateConversation(db, owner, conv, unarchived.revision, { action: "delete" });
    assert.equal(await storage.beginFilePurge(db, owner, conv, removedFromHistory.revision - 1), false);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, model, conv, [sourceId]), /FILE_UNAVAILABLE/);
    const restored = await storage.mutateConversation(db, owner, conv, removedFromHistory.revision, { action: "restore" });
    assert.equal((await storage.resolveFileInputs(db, owner, model, conv, [sourceId])).files[0].status, "ready");
    assert.equal(deletes, 0);

    const attempt = randomUUID();
    const attemptRows = [
      db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','合成测试')").bind(attempt, conv),
      db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
        started_at,lease_until,external_model_id) VALUES(?,?,?,'deepseek',1,1,'chat',unixepoch(),unixepoch()+120,'deepseek-flash')`)
        .bind(attempt, owner.userId, modelId),
      db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,thinking_json)
        VALUES(?,?,?,?,'test','{}','general','{}')`).bind(attempt, conv, conv, attempt),
      ...storage.attemptFileWrites(db, attempt, [sourceId]),
    ];
    await db.batch(attemptRows);
    assert.deepEqual(await rows(db, "SELECT file_id FROM chat_history_attempt_files"), [{ file_id: sourceId }]);
    await assert.rejects(() => storage.deleteConversationFile(db, owner, env, conv, sourceId), /FILE_BUSY/);
    await db.prepare("UPDATE chat_history_attempts SET state='done' WHERE id=?").bind(attempt).run();
    refuseDelete = true;
    assert.equal((await storage.deleteConversationFile(db, owner, env, conv, sourceId)).status, "delete_pending");
    await assert.rejects(() => storage.resolveFileInputs(db, owner, model, conv, [sourceId]), /FILE_UNAVAILABLE/);
    refuseDelete = false;
    assert.equal((await storage.deleteConversationFile(db, owner, env, conv, sourceId)).status, "deleted");
    assert.equal((await storage.deleteConversationFile(db, owner, env, conv, sourceId)).status, "deleted");

    responseLost = true;
    const unknownId = randomUUID();
    const unknown = await upload(owner, conv, unknownId, "报告.pdf", pdf);
    assert.equal(unknown.file.status, "unknown");
    assert.equal(unknown.file.billingStatus, "possible_charge");
    assert.equal((await upload(owner, conv, unknownId, "报告.pdf", pdf)).duplicate, true);
    assert.equal(posts, 2);
    assert.equal((await storage.deleteConversationFile(db, owner, env, conv, unknownId)).status, "deleted");
    assert.equal(deletes, 3);
    assert.equal(remote.size, 0);
    missingExpiry = true;
    refuseDelete = true;
    const unverifiedId = randomUUID();
    const delayedUpload = upload(owner, conv, unverifiedId, "缺失有效期.pdf", pdf);
    try {
      await Promise.race([thirdSeen.promise, delayedUpload]);
      const pending = await storage.deleteConversationFile(db, owner, env, conv, unverifiedId);
      assert.equal(pending.status, "delete_pending");
      assert.equal(pending.expiresAt, null);
    } finally {
      releaseThird.resolve();
    }
    const unverified = await delayedUpload;
    assert.equal(unverified.file.status, "delete_pending");
    assert.equal(unverified.file.expiresAt, null);
    assert.equal(unverified.file.billingStatus, "parse_usage_unconfirmed");
    await db.prepare("UPDATE chat_history_files SET expires_at=unixepoch()-1 WHERE id=?").bind(unverifiedId).run();
    const lockSource = await sourceMergeLock(db);
    await assert.rejects(lockSource, /DS_FILE_DELETE_PENDING/);
    await assert.rejects(() => db.prepare("DELETE FROM conversations WHERE id=?").bind(conv).run(), /DS_FILE_DELETE_PENDING/);
    assert.equal(await storage.beginFilePurge(db, owner, conv, restored.revision), false);
    const trash = await storage.mutateConversation(db, owner, conv, restored.revision, { action: "delete" });
    assert.equal(await storage.beginFilePurge(db, outsider, conv, trash.revision), false);
    assert.equal(await storage.beginFilePurge(db, owner, conv, trash.revision - 1), false);
    assert.equal(await storage.beginFilePurge(db, owner, conv, trash.revision), true);
    await assert.rejects(() => storage.mutateConversation(db, owner, conv, trash.revision, { action: "restore" }),
      /DS_FILE_DELETE_PENDING|FILE_DELETE_PENDING/);
    refuseDelete = false;
    assert.equal(await storage.deleteConversationFiles(db, owner, env, conv), true);
    assert.equal(remote.size, 0);
    assert.equal(await storage.beginFilePurge(db, owner, conv, trash.revision), true);
    await assert.rejects(lockSource, /DS_FILE_DELETE_PENDING/);
    await storage.mutateConversation(db, owner, conv, trash.revision, { action: "purge" });
    assert.deepEqual(await rows(db, "SELECT id FROM chat_history_files"), []);
    assert.deepEqual(await rows(db, "SELECT conversation_id FROM chat_history_file_purge_intents"), []);
    assert.equal((await lockSource()).meta.changes, 1);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});
