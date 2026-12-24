import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { fixture, message, seedDatabase } from "./fixtures.mjs";
import { migrateLocal, projectMigrations, withLocalDatabase } from "./local.mjs";
import { chatHistoryMigration, migrationNames, rows } from "./migrations.mjs";
import { appData, migrationProject, temporaryDirectory } from "./test-database.mjs";

const scaleConversations = 3_000;
const volumeMessages = 5_000;
const volume = "volume-history";
const literalSearch = "中文？#A%_";
const longCode = "```text\n" + "中文，Markdown 长代码。".repeat(420) + "\n```";
const actor = { userId: fixture.alice, tokenDigest: "S".repeat(43) };
const legacyJob = "J".repeat(43);

async function storage() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      loader: "ts", contents: `
        export * from "./server/ds-history/store.ts";
        export * from "./server/ds-history/export.ts";
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

async function seedTask12(db) {
  await seedDatabase(db);
  const preview = "P".repeat(43);
  const sandbox = "Z".repeat(43);
  const grant = "G".repeat(43);
  const version = "V".repeat(43);
  const key = "A".repeat(43);
  await db.batch([
    message(db, { id: "legacy-reply", role: "assistant", content: "旧助手答复" }),
    db.prepare("UPDATE conversations SET title=? WHERE id=?").bind(literalSearch, fixture.bobConversation),
    db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at) " +
      "VALUES (?,?,?,?,?,unixepoch(),unixepoch()+1800)").bind(actor.tokenDigest, fixture.alice,
      fixture.issuer, fixture.aliceSubject, grant),
    db.prepare("INSERT INTO ds_account_merge_sandbox VALUES (?)").bind(sandbox),
    db.prepare(`INSERT INTO ds_merge_preview_plans(id,user_id,session_digest,actor_grant,issuer,actor_subject,
      source_keys,proof_refs,keep_key,config_key,snapshot_version,statement_version,privilege_block,created_at,changed_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,'current','current',?,'ds_merge_preview_v1',0,unixepoch(),unixepoch(),unixepoch()+600)`)
      .bind(preview, fixture.alice, actor.tokenDigest, grant, fixture.issuer, fixture.aliceSubject,
        JSON.stringify([key]), JSON.stringify([key]), version),
    db.prepare(`INSERT INTO ds_account_merges(id,preview_id,version,sandbox_id,client_key,actor_user_id,issuer,actor_subject,
      keep_user_id,config_user_id,state,archive_summary,aeris_receipt)
      VALUES (?,?,?,?,?,?,?,?,?,?,'COMMITTED','{"conversation":1,"message":1,"profile":0,"role":0,"conversation_memory":0}',
        '{"state":"COMMITTED"}')`).bind(legacyJob, preview, version, sandbox, key, fixture.alice,
      fixture.issuer, fixture.aliceSubject, fixture.bob, fixture.bob),
    db.prepare(`INSERT INTO ds_account_merge_members(merge_id,issuer,subject,user_id,label,verified_email,email_verified_at,
      session_version,security_version) VALUES(?,?,?,?,'Source',?,?,1,1)`)
      .bind(legacyJob, fixture.issuer, fixture.aliceSubject, fixture.alice, fixture.email, fixture.time),
    db.prepare("INSERT INTO ds_account_merge_history VALUES(?,?,'message',?,?,?,json_object('text',?))")
      .bind(legacyJob, fixture.alice, fixture.message, fixture.aliceConversation, fixture.roleKey, "Legacy archive evidence"),
  ]);
}

async function seedVolume(db) {
  await db.batch([
    db.prepare(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<?)
      INSERT INTO conversations(id,user_id,role_key,title,created_at,updated_at)
      SELECT printf('scale-%04d',n),?,'general',iif(n=?,'标题 ' || ?,'会话 ' || n),?,? FROM numbers`)
      .bind(scaleConversations, fixture.alice, scaleConversations, literalSearch, fixture.time, fixture.time),
    db.prepare(`INSERT INTO chat_messages(id,conversation_id,role,content,created_at)
      SELECT 'm-' || id,id,'user',CASE id WHEN 'scale-0001' THEN ? WHEN 'scale-0999' THEN ?
        ELSE '消息 ' || id END,? FROM conversations WHERE id GLOB 'scale-*'`)
      .bind("前缀 " + literalSearch.toLowerCase() + " 后缀", "中文？#aXY", fixture.time),
    db.prepare("INSERT INTO conversations(id,user_id,role_key,title,created_at,updated_at) VALUES(?,?,'general','长会话',?,?)")
      .bind(volume, fixture.alice, fixture.time, fixture.time),
    db.prepare(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<?)
      INSERT INTO chat_messages(id,conversation_id,role,content,created_at)
      SELECT printf('volume-%05d',n),?,'user',iif(n=?,? || char(10) || ?,'较早消息 ' || n),? FROM numbers`)
      .bind(volumeMessages, volume, volumeMessages, literalSearch, longCode, fixture.time),
  ]);
}

const archiveCopy = db => rows(db, "SELECT * FROM ds_account_merge_history WHERE merge_id=?", legacyJob);

test("Task 13 upgrades existing D1 history, verifies indexed pagination and purges a deep branch tree", async t => {
  const names = await migrationNames(projectMigrations);
  const project = await migrationProject(await temporaryDirectory(t), names.slice(0, names.indexOf(chatHistoryMigration)));
  const prior = await migrateLocal(project);
  const previous = await withLocalDatabase(project, async db => {
    await seedTask12(db);
    await seedVolume(db);
    return { data: await appData(db), archive: await archiveCopy(db) };
  });
  await cp(join(projectMigrations, chatHistoryMigration), join(project.migrations, chatHistoryMigration));
  const upgraded = await migrateLocal(project);
  assert.deepEqual(upgraded.before, prior.after);
  assert.equal(upgraded.after.at(-1).name, chatHistoryMigration);
  const store = await storage();

  await withLocalDatabase(project, async db => {
    assert.deepEqual(await appData(db), previous.data);
    assert.deepEqual(await archiveCopy(db), previous.archive);
    const root = "legacy:" + fixture.aliceConversation;
    assert.deepEqual(await rows(db, "SELECT message_id,position FROM chat_history_branch_messages WHERE branch_id=? ORDER BY position", root),
      [{ message_id: fixture.message, position: 1 }, { message_id: "legacy-reply", position: 2 }]);
    assert.equal((await store.readDetail(db, actor, fixture.aliceConversation, root, null, null, null)).messages.at(-1).content,
      "旧助手答复");
    await assert.rejects(() => db.prepare("UPDATE conversations SET active_branch_id=? WHERE id=?")
      .bind("legacy:" + fixture.bobConversation, fixture.aliceConversation).run(), /invalid active history branch/);
    await assert.rejects(() => db.prepare("INSERT INTO chat_history_branch_messages VALUES(?,?,?,3)")
      .bind(root, fixture.aliceConversation, "volume-00001").run(), /FOREIGN KEY/);

    await t.test("3,002 owned conversations and 8,002 original messages use bounded cursors and literal Chinese search", async t => {
      const stats = [];
      const observedDb = {
        prepare(sql) {
          const statement = db.prepare(sql);
          return { first: (...args) => statement.first(...args), bind(...bindings) {
            return { async all() {
              const start = performance.now();
              const result = await statement.bind(...bindings).all();
              stats.push({ sql, bindings, ms: performance.now() - start, candidateRows: result.results.length,
                rowsRead: result.meta.rows_read });
              return result;
            } };
          } };
        },
      };
      await db.prepare("UPDATE conversations SET pinned=1 WHERE id='scale-1800'").run();
      const ids = [];
      let cursor = null;
      do {
        const page = await store.listConversations(observedDb, actor, "recent", cursor);
        assert.ok(page.items.length <= 24);
        ids.push(...page.items.map(row => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      const listPages = stats.length;
      assert.equal(ids.length, scaleConversations + 2);
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(ids[0], "scale-1800");
      assert.equal(ids[1], volume);
      assert.ok(!ids.includes(fixture.bobConversation));
      const list = stats[2];
      const listPlan = (await rows(db, "EXPLAIN QUERY PLAN " + list.sql, ...list.bindings)).map(row => row.detail);
      assert.ok(listPlan.some(detail => detail.includes("conversations_history_recent")), listPlan.join("\n"));

      const matches = [];
      do {
        const page = await store.searchConversations(observedDb, actor, "recent", literalSearch, cursor);
        matches.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(matches.map(row => [row.id,row.messageId]), [
        ["scale-0001","m-scale-0001"], ["scale-3000",undefined], [volume,"volume-05000"],
      ]);
      const searches = stats.slice(listPages);
      const search = searches[3];
      const searchPlan = (await rows(db, "EXPLAIN QUERY PLAN " + search.sql, ...search.bindings)).map(row => row.detail);
      assert.ok(searchPlan.some(detail => detail.includes("chat_messages_history_user_search (conversation_id=? AND id>?)")),
        searchPlan.join("\n"));
      assert.ok(searches.every(stat => stat.candidateRows <= 193));
      const summarize = group => ({
        pages: group.length, elapsedMs: Number(group.reduce((sum, stat) => sum + stat.ms, 0).toFixed(2)),
        maxPageMs: Number(Math.max(...group.map(stat => stat.ms)).toFixed(2)),
        maxCandidates: Math.max(...group.map(stat => stat.candidateRows)),
        maxRowsRead: Math.max(...group.map(stat => stat.rowsRead ?? 0)),
      });
      t.diagnostic(JSON.stringify({ list: summarize(stats.slice(0,listPages)), listPlan,
        search: summarize(searches), searchPlan }));

      const last = await store.readDetail(db, actor, volume, null, null, null, null);
      assert.equal(last.messages.length, 16);
      assert.equal(last.messages.at(-1).content, literalSearch + "\n" + longCode);
      const older = await store.readDetail(db, actor, volume, null, last.nextCursor, null, null);
      assert.equal(older.messages.at(-1).id, "volume-04984");
      const located = await store.readDetail(db, actor, volume, null, null, null, matches.at(-1).messageId);
      assert.equal(located.messages.at(-1).id, "volume-05000");
    });

    await t.test("stream export and resumable JSON handle legacy body size, stable cursors and schema version", async () => {
      const json = await store.exportConversation(db, actor, volume, "json");
      const full = await json.json();
      assert.equal(full.schema_version, 1);
      assert.equal(full.messages.length, volumeMessages);
      assert.equal(full.branchMessages.length, volumeMessages);
      assert.equal(full.messages.at(-1).content, literalSearch + "\n" + longCode);
      const markdown = await store.exportConversation(db, actor, fixture.aliceConversation, "markdown");
      assert.match(await markdown.text(), /分支消息顺序[\s\S]+旧助手答复/);

      await db.prepare(`UPDATE chat_messages SET content=replace(hex(zeroblob(600000)),'0','X')
        WHERE conversation_id=? AND id BETWEEN 'volume-00001' AND 'volume-00018'`).bind(volume).run();
      await assert.rejects(() => store.exportConversation(db, actor, volume, "json"), /HISTORY_EXPORT_USE_PAGES/);
      const first = await store.exportConversationPage(db, actor, volume, "messages", null);
      assert.equal(first.schema_version, 1);
      assert.deepEqual(first.items.map(item => [item.id,item.content.length]), [["volume-00001",1_200_000]]);
      assert.equal(first.items[0].seek0, undefined);
      assert.equal(first.items[0].more, undefined);
      const second = await store.exportConversationPage(db, actor, volume, "messages", first.nextCursor);
      assert.deepEqual(second.items.map(item => [item.id,item.content.length]), [["volume-00002",1_200_000]]);
      await assert.rejects(() => store.exportConversationPage(db, actor, volume, "branchAttempts", first.nextCursor), /INVALID_REQUEST/);
      await assert.rejects(() => store.exportConversationPage(db, actor, fixture.bobConversation, "messages", null), /HISTORY_NOT_FOUND/);
      await store.mutateConversation(db, actor, volume, first.conversation.revision, { action: "rename", title: "导出后修改" });
      await assert.rejects(() => store.exportConversationPage(db, actor, volume, "messages", second.nextCursor), /HISTORY_REVISION_CONFLICT/);
    });

    await t.test("privacy purge removes branch and retry relations, leaves usage evidence and honors a Task 09 archive", async () => {
      await db.batch([
        db.prepare(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<1250)
          INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id)
          SELECT printf('depth-%04d',n),?,iif(n=1,'legacy:' || ?,printf('depth-%04d',n-1)),'volume-00001' FROM numbers`)
          .bind(volume, volume),
        db.prepare("INSERT INTO chat_history_branch_messages VALUES('depth-1250',?,'volume-00001',1)").bind(volume),
        db.prepare(`INSERT INTO chat_history_attempts(id,conversation_id,branch_id,message_id,retry_of,request_hash,
          model_json,persona,thinking_json,state,answer,thinking)
          VALUES ('deep-original',?,'legacy:' || ?,'volume-00001',NULL,'fp','{}','general','{}','done','Answer 1',''),
            ('deep-retry',?,'depth-1250','volume-00001','deep-original','fp','{}','general','{}','length','Answer 2','Public thought')`)
          .bind(volume, volume, volume),
        db.prepare("INSERT INTO chat_history_branch_attempts VALUES('depth-1250','volume-00001','deep-original',1)," +
          "('depth-1250','volume-00001','deep-retry',2)"),
        db.prepare("INSERT INTO memory_entries(id,user_id,scope,conversation_id,content) VALUES('volume-memory',?,'conversation',?,'Linked')")
          .bind(fixture.alice, volume),
        db.prepare(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
          started_at,lease_until,finished_at,outcome) VALUES('deep-retry',?,'model','deepseek',1,1,'chat',
            unixepoch()-2,unixepoch()+60,unixepoch(),'completed')`).bind(fixture.alice),
      ]);
      const attempts = await store.exportConversationPage(db, actor, volume, "attempts", null);
      assert.deepEqual(attempts.items.map(({ id, retryOf }) => [id,retryOf]), [["deep-original",null],["deep-retry","deep-original"]]);
      assert.ok(!JSON.stringify(attempts).includes("request_hash"));
      const removed = await store.mutateConversation(db, actor, volume, attempts.conversation.revision, { action: "delete" });
      assert.ok(removed.deletedAt);
      assert.equal(await store.mutateConversation(db, actor, volume, removed.revision, { action: "purge" }), null);
      for (const table of ["chat_messages","chat_history_branches","chat_history_branch_messages","chat_history_attempts","memory_entries"]) {
        assert.deepEqual(await rows(db, `SELECT count(*) AS n FROM ${table} WHERE conversation_id=?`, volume), [{ n: 0 }]);
      }
      assert.deepEqual(await rows(db, "SELECT count(*) AS n FROM chat_history_branch_attempts"), [{ n: 0 }]);
      assert.deepEqual(await rows(db, "SELECT kind,message_id FROM chat_history_invalidations WHERE conversation_id=? ORDER BY id",
        volume), [{ kind: "delete", message_id: null }, { kind: "purge", message_id: null }]);
      assert.equal((await db.prepare("SELECT outcome FROM ds_generation_events WHERE id='deep-retry'").first()).outcome,"completed");
      const retained = await store.mutateConversation(db, actor, fixture.aliceConversation, 1, { action: "delete" });
      await assert.rejects(() => store.mutateConversation(db, actor, fixture.aliceConversation, retained.revision, { action: "purge" }),
        /HISTORY_LOCKED/);
      assert.deepEqual(await archiveCopy(db), previous.archive);
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    });
  });
});
