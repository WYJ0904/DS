import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { semanticQueries, semanticRecords } from "./task36-semantic-corpus.mjs";

const endpoint = new URL("/api/embed", process.env.DS_TASK36_OLLAMA_URL ?? "http://127.0.0.1:11446");
assert.ok(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1", "This evaluation uses an isolated loopback Ollama instance");
const model = process.env.DS_TASK36_EMBEDDING_MODEL ?? "bge-m3";
const root = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: { contents: 'export { parseHistorySearchQuery } from "./server/ds-history-retrieval/lexical";\n'
    + 'export { rankHistoryDocuments } from "./server/ds-history-retrieval/search";', resolveDir: root, loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"],
});
const { parseHistorySearchQuery, rankHistoryDocuments } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

async function embed(input) {
  const response = await fetch(endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, input, truncate: false }),
    signal: AbortSignal.timeout(120_000),
  });
  assert.ok(response.ok, "local embedding provider returned " + response.status);
  const output = await response.json();
  assert.equal(output.embeddings.length, input.length);
  return output.embeddings.map(values => {
    assert.ok(values.length > 0 && values.every(Number.isFinite));
    const norm = Math.hypot(...values);
    assert.ok(norm > 0);
    return values.map(value => value / norm);
  });
}

const indexStarted = performance.now();
const embeddings = await embed(semanticRecords.map(row => row.text));
const indexingMs = performance.now() - indexStarted;
const queries = [];
for (const row of semanticQueries) {
  const started = performance.now();
  const [vector] = await embed([row.q]);
  const embeddingMs = performance.now() - started;
  const allowed = semanticRecords.flatMap((record, index) =>
    (record.account ?? "owner") === (row.account ?? "owner") && (record.roleRef ?? "general") === row.roleRef
      ? [{ record, vector: embeddings[index] }] : []);
  const lexical = rankHistoryDocuments(allowed.map(({ record }) => ({
    kind: "message", sourceId: record.key, content: record.text, roleRef: row.roleRef, status: "active",
    conversationId: record.key, messageId: record.key, timestamp: record.timestamp ?? "2026-11-20T08:00:00.000Z",
  })), parseHistorySearchQuery(row.q), { roleRef: row.roleRef, scope: "active" }, 10);
  const lexicalRanks = new Map(lexical.map((item, rank) => [item.id.slice("message:".length), rank + 1]));
  const ranked = allowed.map(({ record, vector: value }) => ({
    key: record.key,
    similarity: value.reduce((sum, number, index) => sum + number * vector[index], 0),
    lexicalRank: lexicalRanks.get(record.key),
  }));
  queries.push({ labeled: row.relevant, embeddingMs, ranked });
}

function score(threshold, lexicalWeight) {
  let hits = 0;
  let returned = 0;
  let labeled = 0;
  let noMatchFalse = 0;
  for (const sample of queries) {
    const selected = sample.ranked.map(item => ({ ...item, rank: item.similarity + (item.lexicalRank ? lexicalWeight / item.lexicalRank : 0) }))
      .filter(item => item.rank >= threshold).sort((a, b) => b.rank - a.rank).slice(0, 5);
    hits += selected.filter(item => sample.labeled.includes(item.key)).length;
    returned += selected.length;
    labeled += sample.labeled.length;
    if (sample.labeled.length === 0 && selected.length) noMatchFalse++;
  }
  return { threshold, lexicalWeight, hits, returned, labeled, recallAt5: hits / labeled,
    precisionAt5: returned ? hits / returned : 0, noMatchFalse };
}

const times = queries.map(row => row.embeddingMs).sort((a, b) => a - b);
const thresholds = [0.4, 0.5, 0.6, 0.7, 0.8];
console.log(JSON.stringify({
  model, dimensions: embeddings[0].length, documents: embeddings.length, cases: queries.length, indexingMs,
  embeddingP50Ms: times[Math.ceil(times.length * 0.50) - 1], embeddingP95Ms: times[Math.ceil(times.length * 0.95) - 1],
  results: [0, 0.06].flatMap(lexicalWeight => thresholds.map(threshold => score(threshold, lexicalWeight))),
}, null, 2));
