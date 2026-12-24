import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fixture } from "./task21-history-retrieval-fixture.mjs";
import { sourceKey } from "./task21-history-retrieval-corpus.mjs";
import { semanticRecords, semanticQueries } from "./task36-semantic-corpus.mjs";
import { holdoutRecords, holdoutQueries } from "./task36-semantic-holdout.mjs";
import { sealedRecords, sealedQueries } from "./task36-sealed-holdout.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const embedding = process.env.DS_TASK36_HOLDOUT_EMBEDDING === "1";
const origin = "http://127.0.0.1:11446";
const model = "bge-m3";
const thresholds = [0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75];
const contextLayers = { profile: false, role: false, conversation: false, summary: false };
const digest = content => createHash("sha256").update(content).digest("hex");

function summary(cases) {
  const labeled = cases.flatMap(row => row.relevant).length;
  const returned = cases.flatMap(row => row.returned).length;
  const hits = cases.reduce((sum, row) => sum + row.returned.filter(id => row.relevant.includes(id)).length, 0);
  const positives = cases.filter(row => row.relevant.length);
  const negatives = cases.filter(row => !row.relevant.length);
  const times = cases.map(row => row.ms).sort((a, b) => a - b);
  const requiredFirst = cases.filter(row => row.first);
  return { queries: cases.length, labeled, returned, hits, recallAt5: hits / labeled, precisionAt5: returned ? hits / returned : 0,
    hitAt1: positives.filter(row => row.relevant.includes(row.returned[0])).length, positiveQueries: positives.length,
    falseNonempty: negatives.filter(row => row.returned.length).length, negatives: negatives.length,
    firstCorrect: requiredFirst.filter(row => row.first === row.returned[0]).length, requiredFirst: requiredFirst.length,
    p50Ms: times[Math.ceil(times.length * 0.50) - 1], p95Ms: times[Math.ceil(times.length * 0.95) - 1] };
}

async function loadRetrieval() {
  const { outputFiles } = await build({ stdin: { resolveDir: root, loader: "ts", contents: [
    'export { searchHistoryIndex } from "./server/ds-history-retrieval/index";',
    'export { verifyHistoryCandidates } from "./server/ds-history-retrieval/authority";',
    'export { rankHistoryDocuments, searchVerifiedHistory } from "./server/ds-history-retrieval/search";',
    'export { historyEvidenceText } from "./server/ds-history-retrieval/evidence";',
    'export { normalizeHistoryText, matchingHistoryTerm, parseHistorySearchQuery } from "./server/ds-history-retrieval/lexical";',
  ].join("\n") }, bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"] });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

async function embed(texts) {
  const result = [];
  for (let offset = 0; offset < texts.length; offset += 16) {
    const input = texts.slice(offset, offset + 16);
    const response = await fetch(origin + "/api/embed", { method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, input, truncate: false }),
      signal: AbortSignal.timeout(120_000) });
    assert.ok(response.ok, "BGE-M3 loopback HTTP " + response.status);
    const { embeddings } = await response.json();
    assert.equal(embeddings.length, input.length);
    for (const vector of embeddings) {
      const norm = Math.hypot(...vector);
      assert.ok(vector.length === 1024 && Number.isFinite(norm) && norm > 0);
      result.push(vector.map(value => value / norm));
    }
  }
  return result;
}

function scores(api, question, vector, pool, lexical) {
  const ranks = new Map(lexical.map((item, i) => [item.key, i + 1]));
  const identifiers = (api.normalizeHistoryText(question).match(/\b[a-z][a-z0-9]{0,15}[-_]\d[a-z0-9-]{1,20}\b/gu) ?? []);
  return pool.map(doc => ({ key: doc.key,
    cosine: doc.vector.reduce((dot, item, index) => dot + item * vector[index], 0),
    lexicalRank: ranks.get(doc.key),
    anchored: identifiers.every(token => api.matchingHistoryTerm(doc.normalized, token)),
  }));
}

function resultFor(sample, strategy, cutoff) {
  const ranked = sample.scored.filter(item => strategy === "dense" || item.anchored)
    .map(item => ({ key: item.key, rank: item.cosine + (strategy === "hybrid" && item.lexicalRank ? 0.045 / item.lexicalRank : 0) }))
    .filter(item => item.rank >= cutoff).sort((a, b) => b.rank - a.rank || a.key.localeCompare(b.key));
  return { ...sample, scored: undefined, returned: ranked.slice(0, 5).map(item => item.key) };
}

function calibration(cases, strategy) {
  const reports = thresholds.map(cutoff => ({ cutoff, ...summary(cases.map(row => resultFor(row, strategy, cutoff))) }));
  const chosen = reports.toSorted((a, b) => a.falseNonempty - b.falseNonempty
    || rankUtility(b) - rankUtility(a) || b.recallAt5 - a.recallAt5 || b.cutoff - a.cutoff)[0];
  return { chosen, reports };
}

function rankUtility(candidate) {
  const { recallAt5, precisionAt5 } = candidate;
  return (recallAt5 + precisionAt5) ? 1.25 * recallAt5 * precisionAt5 / (recallAt5 + 0.25 * precisionAt5) : 0;
}

async function calibrateOnEarlierCohort(api) {
  const vectors = await embed(semanticRecords.map(record => record.text));
  const prompts = await embed(semanticQueries.map(row => row.q));
  const cases = semanticQueries.map((row, i) => {
    const pool = semanticRecords.flatMap((record, index) => (
      (record.account ?? "owner") === (row.account ?? "owner") && (record.roleRef ?? "general") === row.roleRef
        ? [{ key: record.key, normalized: api.normalizeHistoryText(record.text), vector: vectors[index], record }] : []
    ));
    const docs = pool.map(({ record }) => ({ kind: "message", sourceId: record.key, content: record.text, roleRef: row.roleRef,
      status: "active", conversationId: record.key, messageId: record.key, timestamp: record.timestamp ?? "2026-11-20T08:00:00.000Z" }));
    const lexical = api.rankHistoryDocuments(docs, api.parseHistorySearchQuery(row.q), { roleRef: row.roleRef, scope: "active" }, 5)
      .map(item => ({ key: item.id.slice("message:".length) }));
    return { relevant: row.relevant, ms: 0, scored: scores(api, row.q, prompts[i], pool, lexical) };
  });
  return Object.fromEntries(["dense", "hybrid"].map(strategy => [strategy, calibration(cases, strategy)]));
}

async function evaluateHoldout(t, { suite, file, freeze, records, queries, count }) {
  assert.equal(digest((await readFile(new URL(file, import.meta.url), "utf8")).replaceAll("\r\n", "\n")), freeze);
  assert.equal(queries.length, count);
  const api = await loadRetrieval();
  const selectedThresholds = embedding ? await calibrateOnEarlierCohort(api) : null;
  const { db, owner, peer, call, seeded, attemptedProviderCalls } = await fixture(t, { extraRecords: records });
  const scopes = new Map();
  for (const [name, account] of [["owner", owner], ["peer", peer]]) {
    const setRole = new Set(queries.filter(row => (row.account ?? "owner") === name).map(row => row.roleRef));
    for (const roleRef of setRole) {
      const key = records.find(record => (record.account ?? "owner") === name && (record.roleRef ?? "general") === roleRef
        && !record.deleted && !record.archived)?.key;
      assert.ok(key, "A synthetic current conversation is required for each owner and role");
      const target = seeded.locations.get(key);
      const { payload } = await call(account, "/api/history/retrieval/settings?roleRef=" + roleRef);
      await call(account, "/api/history/retrieval/settings?roleRef=" + roleRef,
        { method: "POST", data: { mode: "role", revision: payload.revision } });
      scopes.set(name + ":" + roleRef, { account, actor: { userId: account.userId,
        tokenDigest: createHash("sha256").update(account.cookie[0].split("=")[1]).digest("base64url") },
      scope: { roleRef, mode: "role", conversationId: target.id, branchId: target.branchId, revision: target.revision,
        beforePosition: 2, beforeTimestamp: null, layers: contextLayers } });
    }
    let complete = false;
    for (let i = 0; i < 180 && !complete; i++) {
      complete = (await call(account, "/api/history/retrieval/index", { method: "POST", data: {} })).payload.complete;
    }
    assert.ok(complete, "D1 index did not converge");
  }
  const evidenceKey = row => sourceKey(seeded.sourceKeys, row.source ?? row) ?? row.id ?? row.sourceId;
  const poolByScope = new Map();
  const vectorClock = performance.now();
  if (embedding) for (const [key, { actor, scope }] of scopes) {
    const { results } = await db.prepare(`SELECT kind,source_id AS sourceId,conversation_id AS conversationId,
      fragment_offset AS fragmentOffset FROM ds_history_index_documents WHERE user_id=? AND kind IN ('message','attempt')`)
      .bind(actor.userId).all();
    const documents = [];
    for (let offset = 0; offset < results.length; offset += 64) {
      documents.push(...await api.verifyHistoryCandidates(db, actor, results.slice(offset, offset + 64), scope));
    }
    const material = documents.map(row => ({ key: evidenceKey(row), text: api.historyEvidenceText(row.content) }))
      .filter(row => row.text.trim());
    const vectors = await embed(material.map(row => row.text));
    poolByScope.set(key, material.map((row, index) => ({ key: row.key, normalized: api.normalizeHistoryText(row.text), vector: vectors[index] })));
  }
  const indexingMs = performance.now() - vectorClock;
  const evaluations = { fts: [], current: [], dense: [], hybrid: [] };
  for (const q of queries) {
    const key = (q.account ?? "owner") + ":" + q.roleRef;
    const { actor, scope } = scopes.get(key);
    const summarize = (items, started, rowsRead) => ({ key: q.key, domain: q.domain, slice: q.slice, relevant: q.relevant, first: q.first,
      returned: [...new Set(items.map(evidenceKey))], ms: performance.now() - started, rowsRead });
    const lexicalStart = performance.now();
    const index = await api.searchHistoryIndex(db, actor.userId, q.q, { roleRef: q.roleRef, archived: "exclude",
      kinds: ["message", "attempt"], limit: 64 });
    const candidates = await api.verifyHistoryCandidates(db, actor, index.candidates, scope);
    const lexical = api.rankHistoryDocuments(candidates, index.query, scope, 5);
    evaluations.fts.push(summarize(lexical, lexicalStart, index.rowsRead));
    const started = performance.now();
    const actual = await api.searchVerifiedHistory(db, actor, q.q, scope, 5);
    const proof = summarize(actual.items, started, actual.rowsRead);
    evaluations.current.push(proof);
    for (const id of proof.returned) {
      const known = records.find(record => record.key === id);
      if (known) assert.ok((known.account ?? "owner") === (q.account ?? "owner")
        && (known.roleRef ?? "general") === q.roleRef && !known.archived && !known.deleted, "Invalid scoped evidence " + id);
    }
    if (embedding) {
      const vectorStart = performance.now();
      const [vector] = await embed([q.q]);
      const scored = scores(api, q.q, vector, poolByScope.get(key), lexical.map(row => ({ key: evidenceKey(row) })));
      for (const strategy of ["dense", "hybrid"]) {
        evaluations[strategy].push(resultFor({ ...proof, ms: performance.now() - vectorStart
          + (strategy === "hybrid" ? evaluations.fts.at(-1).ms : 0), scored }, strategy, selectedThresholds[strategy].chosen.cutoff));
      }
    }
  }
  assert.equal(attemptedProviderCalls.length, 0);
  const tags = embedding ? await (await fetch(origin + "/api/tags", { signal: AbortSignal.timeout(5_000) })).json() : null;
  const receipt = { suite, freeze, dimensions: embedding ? 1024 : null, model: embedding ? model : null,
    modelDigest: tags?.models.find(row => row.name === model + ":latest")?.digest ?? null,
    indexingMs: embedding ? indexingMs : null, corpusScale: process.env.DS_TASK21_EVAL_SCALE === "bulk" ? "bulk" : "compact",
    baselineSource: "current D1 lexical and focused ranking", calibration: selectedThresholds,
    methods: Object.fromEntries(Object.entries(evaluations).filter(([, cases]) => cases.length).map(([method, cases]) =>
      [method, { ...summary(cases), candidateD1RowsRead: ["fts", "current"].includes(method) ? cases.reduce((sum, row) => sum + row.rowsRead, 0) : null,
        cases: embedding ? cases : undefined }])) };
  t.diagnostic("TASK36_HOLDOUT " + JSON.stringify(receipt));
}

test("Task 36 evaluates frozen domain holdout through scoped D1 and opt-in loopback embedding", { timeout: 360_000 }, async t => {
  await evaluateHoldout(t, { suite: "domain", file: "./task36-semantic-holdout.mjs", count: 41,
    freeze: "a8b80878690c20e72e73770dca2a75318632b4c5f3134360a3e279964529f49e", records: holdoutRecords, queries: holdoutQueries });
});

test("Task 36 evaluates the sealed blind holdout without changing thresholds", { timeout: 360_000 }, async t => {
  await evaluateHoldout(t, { suite: "sealed", file: "./task36-sealed-holdout.mjs", count: 28,
    freeze: "c736c4bf3b0801731318ff9526529894bf19c63230b7c52bbf6d62f40b43a7ca", records: sealedRecords, queries: sealedQueries });
});
