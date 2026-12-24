import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { fixturePdf, proDocumentFixtures } from "../chat/task14-documents-fixture.mjs";
import { fixture, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { migrationNames, rows } from "./migrations.mjs";
import { migratedFixtureState, migrationProject, temporaryDirectory } from "./test-database.mjs";

const encode = text => new TextEncoder().encode(text).buffer;
const bytes = buffer => Uint8Array.from(buffer).buffer;
const googleOrigin = "https://generativelanguage.googleapis.com";
const owner = { userId: fixture.alice, tokenDigest: "A".repeat(43) };
const outsider = { userId: fixture.bob, tokenDigest: "B".repeat(43) };
const localSecret = "DS_TASK14_LOCAL_TEXT_SYNTHETIC_KEY";
const geminiSecret = "DS_TASK14_GEMINI_FILES_SYNTHETIC_KEY";
const env = {
  DS_ENV: "local", DS_CHAT_HISTORY_ENABLED: "true", DS_CHAT_FILES_ENABLED: "true",
  DS_CHAT_FILE_MODELS: "deepseek-flash,deepseek-v4-pro,gemini-3.1-flash-lite",
  DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: randomBytes(32).toString("base64url") } }),
};
const pdf = encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");

async function loadStorage() {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: [
      'export * from "./server/ds-files/store.ts";',
      'export * from "./server/ds-models/store.ts";',
      'export { encryptCredential } from "./server/ds-models/credentials.ts";',
      'export { createConversation } from "./server/ds-history/store.ts";',
    ].join("\n") },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

test("Workerd D1 admits Gemini files and encrypted V4 Pro text under the existing attachment contract", { timeout: 90_000 }, async t => {
  const folder = await temporaryDirectory(t);
  const [storage, statePath] = await Promise.all([loadStorage(), migratedFixtureState(folder)]);
  const actualFetch = globalThis.fetch;
  const received = [];
  let googleFile;
  let hostileUploadUrl = false;
  let refuseDelete = true;
  let processing = true;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== googleOrigin) {
      assert.notEqual(url.hostname, "example.invalid");
      return actualFetch(input, init);
    }
    received.push({ path: url.pathname, method: init.method ?? "GET", query: url.search });
    assert.equal(init.redirect, "manual");
    const headers = new Headers(init.headers);
    if (headers.get("X-Goog-Upload-Command") === "start") {
      assert.equal(url.pathname, "/upload/v1beta/files");
      assert.equal(headers.get("X-Goog-Api-Key"), geminiSecret);
      assert.equal(headers.get("X-Goog-Upload-Header-Content-Type"), "application/pdf");
      assert.equal(headers.get("X-Goog-Upload-Header-Content-Length"), String(pdf.byteLength));
      const { file } = JSON.parse(init.body);
      assert.match(file.name, /^files\/ds-[0-9a-f-]{36}$/);
      assert.doesNotMatch(init.body, /private-report/);
      googleFile = { name: file.name, sizeBytes: String(pdf.byteLength), mimeType: "application/pdf",
        createTime: new Date().toISOString(), expirationTime: new Date(Date.now() + 48 * 3600_000).toISOString(),
        uri: googleOrigin + "/v1beta/" + file.name };
      return new Response(null, { headers: { "X-Goog-Upload-URL": (hostileUploadUrl ? "https://example.invalid" : googleOrigin)
        + "/upload/v1beta/files?upload_id=controlled-fixture&upload_protocol=resumable" } });
    }
    if (headers.get("X-Goog-Upload-Command") === "upload, finalize") {
      assert.equal(url.pathname, "/upload/v1beta/files");
      assert.equal(url.searchParams.get("upload_id"), "controlled-fixture");
      assert.equal(headers.get("X-Goog-Api-Key"), null);
      assert.equal(headers.get("X-Goog-Upload-Offset"), "0");
      assert.deepEqual(new Uint8Array(init.body), new Uint8Array(pdf));
      return Response.json({ file: { ...googleFile, state: processing ? "PROCESSING" : "ACTIVE" } });
    }
    assert.equal(headers.get("X-Goog-Api-Key"), geminiSecret);
    assert.equal(url.pathname, "/v1beta/" + googleFile.name);
    if (init.method === "DELETE") {
      return refuseDelete ? Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 }) : Response.json({});
    }
    return Response.json({ ...googleFile, state: processing ? "PROCESSING" : "ACTIVE" });
  });

  await withLocalDatabase({ statePath }, async db => {
    await seedDatabase(db);
    const identities = [
      { modelId: randomUUID(), provider: "google", externalId: "gemini-3.1-flash-lite", key: geminiSecret },
      { modelId: randomUUID(), provider: "deepseek", externalId: "deepseek-v4-pro", key: localSecret },
    ];
    const connections = await Promise.all(identities.map(async identity => {
      const credential = await storage.encryptCredential(env, identity.provider, identity.key);
      return db.prepare("INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision," +
        "revision,operation_id,discovered_at) VALUES(?,'Synthetic','enabled',?,?,1,1,1,?,unixepoch())")
        .bind(identity.provider, credential.ciphertext, credential.nonce, randomUUID());
    }));
    await db.batch([
      ...[[owner, fixture.aliceSubject], [outsider, fixture.bobSubject]].map(([actor, subject]) =>
        db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)" +
          " VALUES(?,?,?,?,?,unixepoch(),unixepoch()+1800)").bind(actor.tokenDigest, actor.userId, fixture.issuer, subject, actor.tokenDigest)),
      db.prepare("INSERT INTO ds_access_roles(user_id,role) VALUES(?,'admin')").bind(owner.userId),
      ...connections,
      ...identities.map(({ modelId, provider, externalId }) =>
        db.prepare("INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id)" +
          " VALUES(?,?,?,'Synthetic','all',0,?,?)").bind(modelId, provider, externalId, randomBytes(32).toString("base64url"), randomUUID())),
    ]);
    const conversation = randomUUID();
    const otherChat = randomUUID();
    await storage.createConversation(db, owner, conversation, "general");
    await storage.createConversation(db, owner, otherChat, "general");
    const [gemini, pro] = await Promise.all(identities.map(item => storage.resolveChatModel(db, env, owner, item.modelId)));
    assert.ok(gemini && pro);
    assert.deepEqual(storage.fileFormats(gemini.snapshot, env, true), ["pdf", "png", "jpg", "jpeg", "webp"]);
    assert.deepEqual(storage.fileFormats(pro.snapshot, env, true), ["txt", "md", "csv", "pdf", "docx", "xlsx", "pptx"]);
    assert.deepEqual(storage.fileFormats(gemini.snapshot, env, false), []);
    assert.deepEqual(storage.fileFormats(pro.snapshot, { ...env, DS_ENV: "production" }, true), []);
    assert.equal(storage.fileByteLimit(pro.snapshot, "txt"), 65_536);
    assert.equal(storage.fileByteLimit(pro.snapshot, "docx"), 2_097_152);
    assert.equal(storage.fileByteLimit(pro.snapshot, "pdf"), 4_194_304);
    const upload = (model, id, name, value) => storage.uploadConversationFile(
      db, owner, env, model, conversation, id, name, value, new AbortController().signal);

    const geminiId = randomUUID();
    const uploadResponse = await upload(gemini, geminiId, "private-report.pdf", pdf);
    assert.equal(uploadResponse.file.status, "processing");
    assert.equal(uploadResponse.file.billingStatus, "not_separately_billed");
    assert.doesNotMatch(JSON.stringify(uploadResponse), /generativelanguage|files\/ds-/);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, gemini, conversation, [geminiId]), /FILE_UNAVAILABLE/);
    processing = false;
    const refreshed = await storage.listConversationFiles(db, owner, conversation, env);
    assert.equal(refreshed[0].status, "ready");
    const geminiInput = await storage.resolveFileInputs(db, owner, gemini, conversation, [geminiId]);
    assert.deepEqual(geminiInput.geminiFiles, [{ uri: googleFile.uri, mimeType: googleFile.mimeType }]);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, pro, conversation, [geminiId]), /FILE_UNAVAILABLE/);
    await assert.rejects(() => storage.resolveFileInputs(db, outsider, gemini, conversation, [geminiId]), /FILE_UNAVAILABLE/);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, gemini, otherChat, [geminiId]), /FILE_UNAVAILABLE/);

    const localId = randomUUID();
    const payload = "列,含义\r\nA,与角色或权限无关的文字\n";
    const local = await upload(pro, localId, "本地测试.csv", encode(payload));
    assert.equal(local.file.billingStatus, "not_billable");
    assert.equal(local.file.status, "ready");
    const localInputs = await storage.resolveFileInputs(db, owner, pro, conversation, [localId]);
    assert.deepEqual(localInputs.textFiles, [{ name: "本地测试.csv", text: payload.replace("\r\n", "\n") }]);
    const stored = await rows(db, "SELECT nonce,ciphertext FROM chat_history_file_text WHERE file_id=?", localId);
    assert.equal(stored[0].nonce.length, 12);
    assert.ok(!Buffer.from(stored[0].ciphertext).includes(Buffer.from("与角色或权限无关")));
    const document = proDocumentFixtures().find(example => example.format === "xlsx");
    const documentId = randomUUID();
    assert.equal((await upload(pro, documentId, document.name, bytes(document.buffer))).file.status, "ready");
    const extracted = (await storage.resolveFileInputs(db, owner, pro, conversation, [documentId])).textFiles[0].text;
    for (const marker of document.match) assert.ok(extracted.includes(marker));
    assert.equal((await storage.deleteConversationFile(db, owner, env, conversation, documentId)).status, "deleted");
    await assert.rejects(() => storage.resolveFileInputs(db, owner, pro, conversation, [documentId]), /FILE_UNAVAILABLE/);
    await assert.rejects(() => upload(pro, randomUUID(), "visual.pdf", bytes(fixturePdf([""]))), /FILE_TEXT_UNAVAILABLE/);
    await assert.rejects(() => upload(pro, randomUUID(), "too-long.txt", encode("x".repeat(65_537))), /FILE_LIMIT/);
    await assert.rejects(() => upload(gemini, randomUUID(), "invalid.txt", encode("plain")), /FILE_FORMAT_UNSUPPORTED/);
    assert.equal(received.length, 3);

    for (const [model, fileId] of [[gemini, geminiId], [pro, localId]]) {
      const attempt = randomUUID();
      await db.batch([
        db.prepare("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user','附件合成测试')").bind(attempt, conversation),
        db.prepare("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose," +
          "started_at,lease_until,external_model_id) VALUES(?,?,?,?,1,1,'chat',unixepoch(),unixepoch()+120,?)")
          .bind(attempt, owner.userId, model.id, model.provider, model.externalId),
        db.prepare("INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,request_hash,model_json,persona,thinking_json)" +
          " VALUES(?,?,?,?,'task14','{}','general','{}')").bind(attempt, conversation, conversation, attempt),
        ...storage.attemptFileWrites(db, attempt, [fileId]),
      ]);
      await assert.rejects(() => storage.deleteConversationFile(db, owner, env, conversation, fileId), /FILE_BUSY/);
      await db.prepare("UPDATE chat_history_attempts SET state='done' WHERE id=?").bind(attempt).run();
    }
    assert.equal((await storage.deleteConversationFile(db, owner, env, conversation, localId)).status, "deleted");
    assert.deepEqual(await rows(db, "SELECT file_id FROM chat_history_file_text"), []);
    assert.equal(received.length, 3);
    assert.equal((await storage.deleteConversationFile(db, owner, env, conversation, geminiId)).status, "delete_pending");
    refuseDelete = false;
    assert.equal((await storage.deleteConversationFile(db, owner, env, conversation, geminiId)).status, "deleted");
    assert.equal(received.length, 5);

    const expiring = randomUUID();
    await upload(pro, expiring, "expires.md", encode("one hour TTL"));
    await db.batch([
      db.prepare("UPDATE chat_history_files SET expires_at=unixepoch()-1 WHERE id=?").bind(expiring),
      db.prepare("UPDATE chat_history_file_text SET expires_at=unixepoch()-1 WHERE file_id=?").bind(expiring),
    ]);
    await assert.rejects(() => storage.resolveFileInputs(db, owner, pro, conversation, [expiring]), /FILE_UNAVAILABLE/);
    const expired = await storage.listConversationFiles(db, owner, conversation, env);
    assert.equal(expired.find(file => file.id === expiring)?.status, "expired");
    assert.deepEqual(await rows(db, "SELECT file_id FROM chat_history_file_text"), []);

    hostileUploadUrl = true;
    assert.equal((await upload(gemini, randomUUID(), "private-report.pdf", pdf)).file.status, "unknown");
    assert.equal(received.length, 6);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});

test("0027 preserves a retained Pro ciphertext, metadata and the original parser revision", { timeout: 90_000 }, async t => {
  const names = await migrationNames(projectMigrations);
  const migration = "0027_ds_pro_documents.sql";
  const project = await migrationProject(await temporaryDirectory(t), names.slice(0, names.indexOf(migration)));
  await migrateLocal(project);
  const id = randomUUID();
  const modelId = randomUUID();
  const before = await withLocalDatabase(project, async db => {
    await seedDatabase(db);
    await db.batch([
      db.prepare(`INSERT INTO chat_history_files (id,conversation_id,user_id,model_id,credential_revision,content_hash,
        name,kind,format,bytes,purpose,created_at,expires_at,dispatched_at,adapter)
        VALUES(?,?,?,?,1,?,'retained.md','text','md',17,'user_data',unixepoch(),unixepoch()+3600,unixepoch(),'deepseek_pro_text')`)
        .bind(id, fixture.aliceConversation, fixture.alice, modelId, "A".repeat(43)),
      db.prepare(`INSERT INTO chat_history_file_text(file_id,nonce,ciphertext,expires_at)
        SELECT id,?,?,expires_at FROM chat_history_files WHERE id=?`).bind(bytes(Buffer.alloc(12, 7)), bytes(Buffer.alloc(33, 3)), id),
      db.prepare("UPDATE chat_history_files SET state='ready',provider_id=? WHERE id=?").bind("ds-local-" + id, id),
    ]);
    return rows(db, "SELECT * FROM chat_history_file_text WHERE file_id=?", id);
  });
  await cp(join(projectMigrations, migration), join(project.migrations, migration));
  await migrateLocal(project);
  await withLocalDatabase(project, async db => {
    assert.deepEqual(await rows(db, "SELECT * FROM chat_history_file_text WHERE file_id=?", id),
      before.map(row => ({ ...row, parser_revision: 1 })));
    assert.equal((await db.prepare("SELECT state FROM chat_history_files WHERE id=?").bind(id).first()).state, "ready");
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
  });
});
