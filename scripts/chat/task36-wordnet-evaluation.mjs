// Offline comparator only. Pass a directory containing the two pinned archives.
// Node, tar and the repository's existing saxes dependency are sufficient.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SaxesParser } from "saxes";
import { holdoutQueries, holdoutRecords } from "./task36-semantic-holdout.mjs";

const holdoutHash = "a8b80878690c20e72e73770dca2a75318632b4c5f3134360a3e279964529f49e";
const assets = [
  {
    id: "cow", version: "1.1", archive: "cow-1.1.tar.xz", xml: "cow/cow-1.1.xml",
    url: "https://github.com/bond-lab/cow/releases/download/v1.1/cow-1.1.tar.xz",
    license: "https://bond-lab.github.io/cow/LICENSE",
    sha256: "93e9357dda50a38ce626904c2229479afa177df74d9c504aebfeba06ff2f241e",
  },
  {
    id: "omw-en", version: "2.0", archive: "omw-en-2.0.tar.xz", xml: "omw-en/omw-en.xml",
    url: "https://github.com/omwn/omw-data/releases/download/v2.0/omw-en-2.0.tar.xz",
    license: "https://wordnet.princeton.edu/license-and-commercial-use",
    sha256: "0e09dfb7f096bc3f10b9de68ffecf13839fa22ae46fd9b227cec890d204ca1dc",
  },
];
const topK = 5;
const thresholds = [0, 0.15, 0.30];
const openPartsOfSpeech = new Set(["n", "v", "a", "s", "r"]);
const englishFunctionWords = new Set(("a an and are as at be been being by can could did do does for from had has have i in into is it " +
  "its may me might my of on or our she should that the their them they this those to us was we were what when where which " +
  "who whom will with would you your").split(" "));
const han = /^\p{Script=Han}/u;
const latinWord = "[a-z0-9]+(?:[.'/_-][a-z0-9]+)*";
const runs = new RegExp("\\p{Script=Han}+|" + latinWord + "(?: +(?:" + latinWord + "))*", "gu");

function normalize(value) {
  return value.normalize("NFKC").toLowerCase().replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[‐‑‒–—―]/gu, "-").replace(/[‘’]/gu, "'").replace(/\s+/gu, " ").trim();
}

function pieces(text) {
  return (normalize(text).match(runs) ?? []).map(run => han.test(run)
    ? { units: Array.from(run), joiner: "", min: 2, max: 8 }
    : { units: run.split(" "), joiner: " ", min: 1, max: 4 });
}

function termsOf(parts) {
  const terms = new Map();
  for (const part of parts) {
    const { units, joiner } = part;
    if (joiner) {
      for (const word of units) if (!englishFunctionWords.has(word)) terms.set(word, 1);
    } else {
      for (let start = 0; start < units.length; start++) {
        for (let length = 2; length <= 3 && start + length <= units.length; length++) {
          terms.set(units.slice(start, start + length).join(""), 1);
        }
      }
    }
  }
  return terms;
}

function requestedForms(parts, wanted) {
  for (const { units, joiner, min, max } of parts) {
    for (let start = 0; start < units.length; start++) {
      for (let length = min; length <= max && start + length <= units.length; length++) {
        const value = units.slice(start, start + length).join(joiner);
        if (length > 1 || !englishFunctionWords.has(value)) wanted.add(value);
      }
    }
  }
}

async function readLexicon(asset, folder, wanted, lexicon) {
  const archive = join(folder, asset.archive);
  const packed = await readFile(archive);
  assert.equal(createHash("sha256").update(packed).digest("hex"), asset.sha256, "Archive hash " + asset.archive);
  const forms = new Map();
  const wantedIds = new Set();
  const ids = new Map();
  const parser = new SaxesParser();
  let entry;
  let identity;
  let xmlBytes = 0;
  let totalLemmas = 0;
  let totalSynsets = 0;
  parser.on("opentag", ({ name, attributes: attr }) => {
    if (name === "Lexicon") identity = [attr.id, attr.version];
    if (name === "LexicalEntry") {
      entry = { keep: false, forms: new Set(), senses: new Set() };
      totalLemmas++;
    }
    if (name === "Lemma" && entry) entry.keep = openPartsOfSpeech.has(attr.partOfSpeech);
    if ((name === "Lemma" || name === "Form") && entry?.keep) {
      const form = normalize(attr.writtenForm);
      if (wanted.has(form)) entry.forms.add(form);
    }
    if (name === "Sense" && entry?.keep) entry.senses.add(attr.synset);
    if (name === "Synset") {
      totalSynsets++;
      if (wantedIds.has(attr.id)) ids.set(attr.id, /^i\d+$/u.test(attr.ili) ? attr.ili : attr.id);
    }
  });
  parser.on("closetag", ({ name }) => {
    if (name !== "LexicalEntry" || !entry) return;
    for (const form of entry.forms) {
      const senses = forms.get(form) ?? new Set();
      for (const id of entry.senses) {
        senses.add(id);
        wantedIds.add(id);
      }
      forms.set(form, senses);
    }
    entry = undefined;
  });
  const tar = spawn("tar", ["-xOf", archive, asset.xml], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const completed = new Promise((resolve, reject) => {
    tar.once("error", reject);
    tar.once("close", code => code === 0 ? resolve() : reject(new Error("tar exited " + code + " for " + asset.archive)));
  });
  const consume = async () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of tar.stdout) {
      xmlBytes += chunk.length;
      parser.write(decoder.decode(chunk, { stream: true }));
    }
    parser.write(decoder.decode()).close();
  };
  await Promise.all([completed, consume()]);
  assert.deepEqual(identity, [asset.id, asset.version]);
  for (const [form, senses] of forms) {
    const shared = lexicon.get(form) ?? new Set();
    for (const sense of senses) shared.add(ids.get(sense) ?? sense);
    lexicon.set(form, shared);
  }
  return { ...asset, archiveBytes: packed.length, xmlBytes, totalLemmas, totalSynsets,
    selectedForms: forms.size, selectedSynsets: wantedIds.size };
}

function conceptsOf(parts, lexicon) {
  const concepts = new Map();
  for (const { units, joiner, min, max } of parts) {
    for (let start = 0; start < units.length;) {
      let length = Math.min(max, units.length - start);
      for (; length >= min; length--) {
        const form = units.slice(start, start + length).join(joiner);
        const senses = lexicon.get(form);
        if (!senses?.size) continue;
        for (const id of senses) concepts.set(id, Math.max(concepts.get(id) ?? 0, 1 / senses.size));
        break;
      }
      start += Math.max(1, length >= min ? length : 1);
    }
  }
  return concepts;
}

function documentFrequency(rows, field) {
  const frequencies = new Map();
  for (const row of rows) {
    for (const term of row[field].keys()) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  return frequencies;
}

function weighted(features, frequencies, documents) {
  const weights = new Map();
  let norm = 0;
  for (const [feature, frequency] of features) {
    const weight = frequency * (Math.log((documents + 1) / ((frequencies.get(feature) ?? 0) + 1)) + 1);
    weights.set(feature, weight);
    norm += weight * weight;
  }
  return { weights, norm: Math.sqrt(norm) };
}

function cosine(left, right) {
  if (left.norm === 0 || right.norm === 0) return 0;
  let dot = 0;
  for (const [key, value] of left.weights) dot += value * (right.weights.get(key) ?? 0);
  return dot / (left.norm * right.norm);
}

function compare(scope, query) {
  const lexical = weighted(query.terms, scope.termFrequency, scope.rows.length);
  const semantic = weighted(query.concepts, scope.conceptFrequency, scope.rows.length);
  return scope.rows.map(row => {
    const exact = cosine(lexical, row.lexical);
    const synonyms = cosine(semantic, row.semantic);
    return { key: row.key, lexical: exact, synsets: synonyms, blended: (exact + synonyms) / 2 };
  });
}

function metrics(rows) {
  const retrieved = rows.reduce((sum, row) => sum + row.returned.length, 0);
  const relevant = rows.reduce((sum, row) => sum + row.relevant.length, 0);
  const hits = rows.reduce((sum, row) => sum + row.returned.filter(id => row.relevant.includes(id)).length, 0);
  return {
    queries: rows.length, retrieved, relevant, hits,
    recallAt5: relevant ? hits / relevant : null, precisionAt5: retrieved ? hits / retrieved : null,
    falseResultsOnEmpty: rows.filter(row => row.relevant.length === 0 && row.returned.length > 0).length,
    expectedEmpty: rows.filter(row => row.relevant.length === 0).length,
    firstCorrect: rows.filter(row => row.first && row.returned[0] === row.first).length,
    firstLabeled: rows.filter(row => row.first).length,
  };
}

const folder = process.argv[2] || (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "CodexTask36Evaluation", "wordnet"));
assert.ok(folder, "Provide a directory containing the pinned WordNet archives");
const holdoutFile = await readFile(new URL("./task36-semantic-holdout.mjs", import.meta.url));
assert.equal(createHash("sha256").update(holdoutFile).digest("hex"), holdoutHash, "Frozen holdout hash");
const documents = holdoutRecords.filter(row => !row.archived && !row.deleted)
  .map(row => ({ ...row, parts: pieces(row.text) }));
const queries = holdoutQueries.map(row => ({ ...row, parts: pieces(row.q) }));
const wanted = new Set();
for (const { parts } of [...documents, ...queries]) requestedForms(parts, wanted);
const lexicon = new Map();
const inventory = [];
const startup = performance.now();
for (const asset of assets) inventory.push(await readLexicon(asset, folder, wanted, lexicon));
const startupMs = performance.now() - startup;
const scopes = new Map();
const scopeKey = (account, roleRef) => account + ":" + roleRef;
for (const { account, roleRef } of queries) {
  const key = scopeKey(account, roleRef);
  if (scopes.has(key)) continue;
  const allowed = documents.filter(row => (row.account ?? "owner") === account && (row.roleRef ?? "general") === roleRef)
    .map(row => ({ key: row.key, terms: termsOf(row.parts), concepts: conceptsOf(row.parts, lexicon) }));
  const termFrequency = documentFrequency(allowed, "terms");
  const conceptFrequency = documentFrequency(allowed, "concepts");
  const rows = allowed.map(row => ({ key: row.key,
    lexical: weighted(row.terms, termFrequency, allowed.length), semantic: weighted(row.concepts, conceptFrequency, allowed.length) }));
  scopes.set(key, { rows, termFrequency, conceptFrequency });
}
const ranked = queries.map(query => {
  const time = performance.now();
  const scope = scopes.get(scopeKey(query.account, query.roleRef));
  const results = compare(scope, { terms: termsOf(query.parts), concepts: conceptsOf(query.parts, lexicon) });
  return { key: query.key, domain: query.domain, relevant: query.relevant, first: query.first,
    queryMs: performance.now() - time, results };
});
const durations = ranked.map(row => row.queryMs).sort((a, b) => a - b);
const domains = [...new Set(queries.map(row => row.domain))];
const results = ["lexical", "synsets", "blended"].flatMap(method => thresholds.map(threshold => {
  const rows = ranked.map(({ results: candidates, queryMs: _queryMs, ...row }) => ({ ...row,
    returned: candidates.filter(item => item[method] > threshold)
      .sort((a, b) => b[method] - a[method] || a.key.localeCompare(b.key)).slice(0, topK).map(item => item.key) }));
  return {
    method, threshold, ...metrics(rows),
    domains: Object.fromEntries(domains.map(domain => [domain, metrics(rows.filter(row => row.domain === domain))])),
    cases: rows.map(({ key, returned }) => ({ key, returned })),
  };
}));
console.log(JSON.stringify({
  holdoutHash, documents: documents.length, queries: queries.length, resources: inventory, wantedForms: wanted.size, loadedForms: lexicon.size,
  startupMs, queryP50Ms: durations[Math.ceil(durations.length * 0.50) - 1], queryP95Ms: durations[Math.ceil(durations.length * 0.95) - 1],
  method: "Per-scope IDF-weighted cosine. Lexical features use Han bigrams/trigrams and ASCII words. Shared ILI uses one longest known form at each position and inverse sense count. Blend averages the two scores.",
  runtime: "Offline Node synthetic-fixture comparator. Timings exclude D1, network, inference and provider billing. Threshold grid was frozen before evaluating any holdout score.",
  results,
}, null, 2));
