import assert from "node:assert/strict";
import { test } from "node:test";
import "./task36-semantic-history.test.mjs";
import "./task36-holdout-evaluation.test.mjs";
import { queries, sourceKey } from "./task21-history-retrieval-corpus.mjs";
import { corpusScale, fixture } from "./task21-history-retrieval-fixture.mjs";

const retrieval = "/api/history/retrieval";
const settings = retrieval + "/settings";
const index = retrieval + "/index";
const limit = 5;

const searchUrl = (q, scope = "active", roleRef) => retrieval + "?" + new URLSearchParams({
  q, scope, ...(roleRef ? { roleRef } : {}),
});

const summarizeCosts = stats => stats.reduce((total, stat) => ({
  statements: total.statements + stat.statements,
  rowsRead: total.rowsRead + stat.rowsRead,
  rowsWritten: total.rowsWritten + stat.rowsWritten,
  unmeasured: total.unmeasured + stat.unmeasured,
}), { statements: 0, rowsRead: 0, rowsWritten: 0, unmeasured: 0 });

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = percentile => sorted[Math.max(0, Math.ceil(sorted.length * percentile) - 1)];
  return { count: sorted.length, min: sorted[0], p50: rank(.5), p95: rank(.95), max: sorted.at(-1) };
}

async function databaseSize(db) {
  const result = await db.prepare("SELECT 1 AS probe").all();
  return Number.isSafeInteger(result.meta.size_after) && result.meta.size_after > 0 ? result.meta.size_after : null;
}

async function workQueueCount(db, userId) {
  return db.prepare("SELECT count(*) AS n FROM ds_history_index_documents WHERE user_id=?").bind(userId).first("n");
}

async function rebuildIndex(app) {
  const { db, owner, call, login } = app;
  const initialSize = await databaseSize(db);
  const started = performance.now();
  const requestIndex = (actor) => call(actor, index, { method: "POST", data: {} });
  const previous = await call(owner, settings + "?roleRef=general");
  assert.equal(previous.payload.mode, "off");
  const first = await requestIndex(owner);
  assert.equal(typeof first.payload.complete, "boolean");
  assert.equal(first.payload.complete, false, "Indexing the seeded corpus must require bounded continuation");
  const initialDocs = await workQueueCount(db, owner.userId);
  const racingBatches = await Promise.all([requestIndex(owner), requestIndex(owner)]);

  // Reauthentication simulates a client disappearing between maintenance requests.
  // Progress must survive in the isolated D1 ledger.
  await call(owner, "/api/auth/logout", { method: "POST", code: 204 });
  const resumed = await login("task21-fixture-owner");
  assert.equal(resumed.userId, owner.userId);
  Object.assign(owner, resumed);
  const attempts = [first, ...racingBatches];
  for (let step = 0; step < 850 && !attempts.at(-1).payload.complete; step++) {
    attempts.push(await requestIndex(owner));
  }
  assert.equal(attempts.at(-1).payload.complete, true, "bounded runner could not complete saved backlog");
  const completedDocs = await workQueueCount(db, owner.userId);
  assert.ok(completedDocs > initialDocs);
  const retries = [await requestIndex(owner), await requestIndex(owner)];
  assert.ok(retries.every(row => row.payload.complete));
  assert.equal(await workQueueCount(db, owner.userId), completedDocs, "replay duplicated documents");
  const finalSize = await databaseSize(db);
  const elapsedMs = performance.now() - started;
  let peerComplete = false;
  for (let step = 0; step < 220 && !peerComplete; step++) peerComplete = (await requestIndex(app.peer)).payload.complete;
  assert.ok(peerComplete, "independent owner indexing progress");
  const payloadBytes = await db.prepare("SELECT coalesce(sum(length(CAST(normalized_fragment AS BLOB)) + "
    + "length(CAST(short_terms AS BLOB)) + length(CAST(search_scope AS BLOB))), 0) AS n "
    + "FROM ds_history_index_documents WHERE user_id=?").bind(owner.userId).first("n");
  return { initialDocs, completedDocs, steps: attempts.length, replaySteps: retries.length, elapsedMs, initialSize, finalSize, payloadBytes,
    physicalDatabaseDeltaBytes: initialSize !== null && finalSize !== null ? finalSize - initialSize : null,
    d1: summarizeCosts(attempts.map(attempt => attempt.measured)), durationsMs: percentiles(attempts.map(attempt => attempt.elapsedMs)) };
}

async function runEvaluation(app) {
  const { owner, db, call, seeded } = app;
  const cases = [];
  const elapsed = [];
  const d1Costs = [];
  for (const query of queries) {
    const { payload, elapsedMs, measured } = await call(owner, searchUrl(query.q, query.scope, query.roleRef));
    assert.ok(Array.isArray(payload.items), query.key);
    assert.equal(payload.index.complete, true, query.key);
    assert.ok(payload.items.every(item => item.id && item.title && item.snippet && item.source?.historyRevision >= 1
      && item.source?.timestamp && item.source?.origin && item.source?.status), query.key + " source metadata incomplete");
    const returned = payload.items.slice(0, limit).map(item => sourceKey(seeded.sourceKeys, item.source) ?? "<unmapped>");
    const relevant = query.relevant;
    const hits = new Set(returned.filter(result => relevant.includes(result))).size;
    cases.push({ key: query.key, q: query.q, scope: query.scope, ...(query.roleRef ? { roleRef: query.roleRef } : {}),
      relevant, returned, hits, elapsedMs, d1: measured, passed: relevant.length > 0 ? hits > 0 : returned.length === 0 });
    elapsed.push(elapsedMs);
    d1Costs.push(measured);
  }

  const exportedIndex = await db.prepare("SELECT count(*) AS docs FROM ds_history_index_documents WHERE user_id=?").bind(owner.userId).first();
  const relevant = cases.reduce((count, row) => count + row.relevant.length, 0);
  const retrieved = cases.reduce((count, row) => count + row.returned.length, 0);
  const truePositives = cases.reduce((count, row) => count + row.hits, 0);
  const noMatch = cases.filter(row => row.relevant.length === 0);
  const noMatchFalse = noMatch.filter(row => !row.passed).length;
  return { limit, cases, indexDocuments: exportedIndex.docs,
    accuracy: cases.filter(row => row.passed).length / cases.length, topK: { relevant, retrieved, truePositives },
    recallAtK: truePositives / relevant, precisionAtK: retrieved === 0 ? 0 : truePositives / retrieved,
    falseRetrievalRate: retrieved === 0 ? 0 : (retrieved - truePositives) / retrieved,
    noMatchQueries: noMatch.length, noMatchFalse, latencyMs: percentiles(elapsed), d1: summarizeCosts(d1Costs),
    rowsReadPerQuery: percentiles(d1Costs.map(item => item.rowsRead)), rowsWrittenPerQuery: percentiles(d1Costs.map(item => item.rowsWritten)) };
}

async function validateStatusAndLifecycle(app, rebuildSteps) {
  const { db, owner, peer, call, seeded } = app;
  const locate = key => seeded.locations.get(key);
  const look = async (actor, q, scope, roleRef) => (await call(actor, searchUrl(q, scope, roleRef))).payload.items;
  const keys = items => items.map(item => sourceKey(seeded.sourceKeys, item.source));
  assert.equal((await look(owner, "YY-0912", "all")).length, 0);
  assert.ok(keys(await look(peer, "YY-0912", "all")).includes("other-owner"));
  assert.equal((await look(peer, "青岚项目", "all")).length, 0);
  assert.equal((await look(owner, "ZL-1810", "all")).length, 0);
  assert.equal((await look(owner, "garnet-mirage", "all")).length, 0);
  assert.equal((await look(owner, "violet-fossil", "all")).length, 0);
  assert.ok(keys(await look(owner, "蓝莓月台", "all")).includes("assistant-regenerated"));

  const elapsed = locate("qinglan-sql");
  const mutateHistory = async (conversation, action, extra = {}, code = 200) => call(owner, "/api/history/" + conversation.id,
    { method: "PATCH", data: { revision: conversation.revision, action, ...extra }, code });
  const archived = (await mutateHistory(elapsed, "archive")).payload.conversation;
  assert.ok(!keys(await look(owner, "同步数据库", "active")).includes("qinglan-sql"));
  assert.ok(keys(await look(owner, "同步数据库", "archived")).includes("qinglan-sql"));
  const active = (await mutateHistory(archived, "unarchive")).payload.conversation;
  const trashed = (await mutateHistory(active, "delete")).payload.conversation;
  assert.ok(!keys(await look(owner, "同步数据库", "all")).includes("qinglan-sql"));
  const restored = (await mutateHistory(trashed, "restore")).payload.conversation;
  let resurfaced = false;
  for (let step = 0; step < Math.max(20, rebuildSteps * 2) && !resurfaced; step++) {
    resurfaced = (await call(owner, index, { method: "POST", data: {} })).payload.complete;
  }
  assert.equal(resurfaced, true, "restored visibility index did not converge");
  assert.ok(keys(await look(owner, "同步数据库", "all")).includes("qinglan-sql"));
  const readyToPurge = (await mutateHistory(restored, "delete")).payload.conversation;
  await mutateHistory(readyToPurge, "purge", {}, 204);
  assert.ok(!keys(await look(owner, "同步数据库", "all")).includes("qinglan-sql"));
  assert.equal(await db.prepare("SELECT count(*) AS n FROM conversations WHERE id=?").bind(elapsed.id).first("n"), 0);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM ds_history_index_documents WHERE conversation_id=?").bind(elapsed.id).first("n"), 0);

  const activeFork = locate("abandoned-original");
  assert.ok(keys(await look(owner, "晨露码头", "all")).includes("active-edited"));
  const oldBranch = (await mutateHistory(activeFork, "selectBranch", { branchId: activeFork.root })).payload.conversation;
  assert.equal(oldBranch.activeBranchId, activeFork.root);
  assert.ok(keys(await look(owner, "暮雪隧道", "all")).includes("abandoned-original"));
  const newBranch = (await mutateHistory(oldBranch, "selectBranch", { branchId: activeFork.branchId })).payload.conversation;
  assert.equal(newBranch.activeBranchId, activeFork.branchId);
  assert.ok(keys(await look(owner, "晨露码头", "all")).includes("active-edited"));

  const roleSettings = settings + "?roleRef=general";
  const before = (await call(owner, roleSettings)).payload;
  assert.equal(before.mode, "off");
  const on = (await call(owner, roleSettings, { method: "POST", data: { mode: "role", revision: before.revision } })).payload;
  assert.equal(on.mode, "role");
  const off = (await call(owner, roleSettings, { method: "POST", data: { mode: "off", revision: on.revision } })).payload;
  assert.equal(off.mode, "off");
  assert.equal((await call(peer, roleSettings)).payload.mode, "off");
  assert.equal((await call(owner, roleSettings)).payload.revision, off.revision);
  assert.deepEqual(app.attemptedProviderCalls, [], "retrieval or index maintenance attempted a provider call");
}


test("Task 21 indexes historical D1 incrementally and evaluates multilingual retrieval", { timeout: 180_000 }, async t => {
  const app = await fixture(t);
  const rebuild = await rebuildIndex(app);
  const quality = await runEvaluation(app);
  const { locations, sourceKeys, ...corpus } = app.seeded;
  assert.ok(locations.size >= corpus.records && sourceKeys.size >= corpus.originalMessages);
  t.diagnostic(JSON.stringify({
    environment: "isolated compiled Workerd D1; no model access",
    migrations: app.migrationHashes, corpusScale, corpus,
    methodology: "Per-query labels are fixed source identities. Accuracy is any relevant source in top 5 or an empty negative query. Precision and recall micro-average unique relevant hits against returned and labeled items. Latencies include local Pages API auth, retrieval, SQL and response decoding.",
    quality, rebuild,
  }));
  assert.equal(quality.noMatchFalse, 0, "negative route queries retrieved irrelevant or unauthorized history");
  assert.ok(quality.recallAtK >= .85, "Recall@5 on the multilingual corpus fell below .85");
  assert.ok(quality.precisionAtK >= .85, "Precision@5 on the multilingual corpus fell below .85");
  assert.ok(quality.accuracy >= .85, "Recorded source accuracy fell below .85");
  assert.equal(quality.d1.unmeasured + rebuild.d1.unmeasured, 0, "Performance receipt omitted D1 statement metadata");
  assert.ok(quality.d1.rowsRead > 0 && rebuild.d1.rowsWritten > 0);
  await validateStatusAndLifecycle(app, rebuild.steps);
});
