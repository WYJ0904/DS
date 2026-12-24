import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { syntheticDeepSeekUsdPricing } from "../billing/ds-price-catalog-fixtures.mjs";
import { applyFixtureMigrations } from "../db/task27/schema.mjs";
import { seedHistoryCorpus } from "./task21-history-retrieval-corpus.mjs";

const { outputFiles } = await build({
  stdin: { contents: [
    'export { accountContext } from "./server/auth/native-routes";',
    'export { digest } from "./server/auth/tokens";',
    'export { commercialEligibilityTerms } from "./server/contracts/ds-eligibility";',
    'export { encryptCredential } from "./server/ds-models/credentials";',
    'export { beijingPricingDay, publishPriceObservation } from "./server/ds-pricing/store";',
    'export { deepSeekChatPriceMeter } from "./server/ds-pricing/deepseek";',
    'export { advanceContextCompressionJobs, enqueueContextCompression } from "./server/ds-context/jobs";',
    'export { default as maintenance } from "./cloudflare/ds-history-import-maintenance";',
    'export { advanceInheritanceJobs } from "./server/ds-role-inheritance/batches";',
    'export { grantWalletTestCredit } from "./server/ds-wallet/test-credit";',
    'export { beginLogin, readSession, logout } from "./server/auth/store";',
    'export { onRequest } from "./functions/api/[[path]].ts";',
  ].join("\n"), resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts" },
  platform: "neutral", format: "esm", mainFields: ["module", "main"], bundle: true, write: false,
});
const service = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
const opaque = () => randomBytes(32).toString("base64url");

test("Task 38 charges role and background Flash work to paid test funds and resumes after budget recovery",
  { timeout: 140_000 }, async t => {
    const isolated = new Miniflare(convertV4MiniflareOptions({
      modules: true, compatibilityDate: "2026-11-18", d1Databases: { DB: randomUUID() },
      r2Buckets: { STAGING: randomUUID(), ORIGINALS: randomUUID() },
      script: "export default {fetch(){return new Response(null,{status:404})}}",
      outboundService() { throw new Error("The paid history fixture requires synthetic egress"); },
    }));
    t.after(() => isolated.dispose());
    const db = await isolated.getD1Database("DB");
    await applyFixtureMigrations(db);
    const now = Math.floor(Date.now() / 1000);
    const origin = "https://ds.thewyj.uk";
    const issuer = "https://thewyj.uk";
    const modelId = randomUUID();
    const terms = service.commercialEligibilityTerms.version;
    const providerKey = "synthetic-task38-history-wallet";
    const env = {
      DB: db, DS_ENV: "production", DS_AUTH_ORIGIN: origin, DS_AERIS_SSO_ENABLED: "true", DS_ELIGIBILITY_ENABLED: "true",
      DS_TERMS_VERSION: terms, AERIS_ISSUER: issuer, AERIS_CLIENT_ID: "ds-production-v1", AERIS_CLIENT_SECRET: "dsprod_v1_" + opaque(),
      DS_PLATFORM_USAGE_ONLY: "true", DS_CHAT_FREE_ENABLED: "true", DS_CHAT_FREE_MODEL_ID: modelId,
      DS_CHAT_HISTORY_ENABLED: "true", DS_ROLE_MEMORY_ENABLED: "true", DS_USER_MEMORY_ENABLED: "true",
      DS_INTELLIGENT_MEMORY_ENABLED: "true", DS_HISTORY_RETRIEVAL_ENABLED: "true", DS_CONTEXT_BACKGROUND_ENABLED: "true",
      DS_CONTEXT_COMPRESSION_ENABLED: "true",
      DS_WALLET_CHARGING_ENABLED: "true", DS_WALLET_AUTOMATIC_CHARGING_ENABLED: "true",
      DS_MODEL_KEYS: JSON.stringify({ current: 1, keys: { 1: opaque() } }),
    };
    const grants = new Map();
    const statement = (sql, ...values) => db.prepare(sql).bind(...values);
    const installation = randomUUID();
    const staging = await isolated.getR2Bucket("STAGING"), originals = await isolated.getR2Bucket("ORIGINALS");
    await statement(`INSERT INTO ds_history_import_maintenance_guard(id,environment,installation_id,enabled)
      VALUES(1,'production',?,1)`, installation).run();
    const marker = "ds-history-control/v1/maintenance-scope";
    await Promise.all([
      staging.put(marker, ["production", installation, "staging"].join("\n")),
      originals.put(marker, ["production", installation, "originals"].join("\n")),
    ]);
    async function tick() {
      const tasks = [];
      service.maintenance.scheduled({ cron: "*/5 * * * *" }, { ...env,
        DS_HISTORY_IMPORT_MAINTENANCE_ENABLED: "true", DS_HISTORY_IMPORT_MAINTENANCE_SCOPE_ID: installation,
        DS_HISTORY_IMPORT_BUCKET: staging, DS_HISTORY_IMPORT_ORIGINAL_BUCKET: originals,
      }, { waitUntil: task => tasks.push(task) });
      assert.equal(tasks.length, 1);
      await Promise.all(tasks);
    }
    async function account(status = "active") {
      const userId = randomUUID(), token = opaque(), grant = opaque();
      const tokenDigest = await service.digest(token);
      const email = userId + "@example.test";
      grants.set(grant, { userId, active: true });
      await db.batch([
        statement("INSERT INTO users(id,status,verified_email,email_verified_at) VALUES(?,?,?,datetime('now'))", userId, status, email),
        statement("INSERT INTO aeris_identities(issuer,subject,user_id) VALUES(?,?,?)", issuer, userId, userId),
        statement(`INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at,
          grant_expires_at,grant_source_expires_at) VALUES(?,?,?,?,?,?,?,?,?)`,
        tokenDigest, userId, issuer, userId, grant, now - 60, now + 600, now + 600, now + 900),
        statement("INSERT INTO ds_age_attestation(user_id,declared_18_or_older,terms_version) VALUES(?,1,?)", userId, terms),
        statement("INSERT INTO ds_eligibility_emails(normalized_email,email_key,original_user_id,owner_user_id) VALUES(?,?,?,?)",
          email, opaque(), userId, userId),
      ]);
      return { token, userId, tokenDigest, grant, context: await service.accountContext(tokenDigest) };
    }
    // Real native-auth customers stay pending after formally qualifying without becoming staff.
    const owner = await account("pending");
    const finance = await account();
    await statement("INSERT INTO ds_access_roles(user_id,role,billing_adjust) VALUES(?,'admin',1)", finance.userId).run();
    const grant = await service.grantWalletTestCredit(new Request(origin, {
      method: "POST", body: JSON.stringify({ operationId: randomUUID() }),
      headers: { "Content-Type": "application/json" },
    }), db, finance, owner.userId);
    assert.equal(grant.status, 200);
    const encrypted = await service.encryptCredential(env, "deepseek", providerKey);
    await db.batch([
      statement(`INSERT INTO ds_model_connections(provider,name,state,ciphertext,nonce,key_version,credential_revision,revision,operation_id,discovered_at)
        VALUES('deepseek','Synthetic Flash','enabled',?,?,?,1,1,?,unixepoch())`,
      encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion, randomUUID()),
      statement(`INSERT INTO ds_models(id,provider,external_id,discovered_name,mode,percent,rollout_key,operation_id,
        verified_at,verified_credential_revision,chat_compatibility) VALUES(?,'deepseek','deepseek-flash','Synthetic Flash','all',0,?,?,?,1,'text_chat')`,
      modelId, opaque(), randomUUID(), now),
    ]);
    const checkedAt = Date.now() - 100;
    await service.publishPriceObservation(db, { checkedAt, dayStart: service.beijingPricingDay(checkedAt), state: "verified",
      snapshotSha256: "a".repeat(64),
      tariffs: ["cached_input", "uncached_input", "output"].map(name => ({
        meter: service.deepSeekChatPriceMeter("deepseek-flash", name),
        rates: [{ id: "synthetic-list", basis: "list", priceForUnits: "1000000",
          priceMinorUnits: { numerator: "100", denominator: "1" } }],
      })),
    });

    const keys = ["task38-pay-one", "task38-pay-two", "task38-pay-three", "task38-pay-four"];
    const early = "我长期喜欢雨后读散文，最早是从海边书店开始。";
    const nativeEarly = "原生对话的早期约定是每周五检查书目。";
    const queuedMemory = "我喜欢睡前读雨天散文。";
    const seeded = await seedHistoryCorpus(db, { owner: owner.userId, peer: finance.userId }, "compact", "task38-history-wallet",
      [...keys.map((key, index) => ({ key, text: index === 0 ? early : "我习惯每天和朋友散步，地点编号 " + index,
        imported: true, extraMessages: index === 0 ? Array.from({ length: 32 }, (_, ordinal) =>
          "我会记住旅行地方的植物，笔记序号 " + ordinal + "。") : [] })), {
        key: "task38-pay-native-compression", text: nativeEarly,
        extraMessages: Array.from({ length: 32 }, (_, ordinal) => "原生聊天文本 " + ordinal),
      }, {
        key: "task38-memory-after-disconnect", text: queuedMemory,
        attempts: [{ key: "task38-memory-after-disconnect-attempt", text: "我记下了。" }],
      }]);
    const long = seeded.locations.get(keys[0]);
    await statement(`INSERT INTO ds_deepseek_source_messages(conversation_id,source_message_id,source_order,native_message_id,
      fingerprint,original_json,display_json,context_eligible)
      SELECT conversation_id,position,position,message_id,printf('%043d',position),'{}','{}',1
      FROM chat_history_branch_messages WHERE branch_id=? AND position>1`, long.branchId).run();
    const alternateBranch = randomUUID(), alternateMessage = randomUUID();
    const alternateText = "我们约定在周记里记录城外候鸟迁徙。";
    await db.batch([
      statement("INSERT INTO chat_history_branches(id,conversation_id,parent_branch_id,fork_message_id) VALUES(?,?,?,?)",
        alternateBranch, long.id, long.branchId, long.message),
      statement("INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)",
        alternateMessage, long.id, alternateText),
      statement("INSERT INTO chat_history_branch_messages(branch_id,conversation_id,message_id,position) VALUES(?,?,?,1),(?,?,?,2)",
        alternateBranch, long.id, long.message, alternateBranch, long.id, alternateMessage),
      statement(`INSERT INTO ds_deepseek_source_messages(conversation_id,source_message_id,source_order,native_message_id,
        fingerprint,original_json,display_json,context_eligible) VALUES(?,100,100,?,?,'{}','{}',1)`,
      long.id, alternateMessage, opaque()),
      statement("INSERT INTO ds_deepseek_source_branches(conversation_id,source_tip_id,native_branch_id) VALUES(?,100,?)",
        long.id, alternateBranch),
    ]);

    const dispatches = [];
    let reopenedWhileRunning = false;
    let olderJob;
    let focusedJob;
    const directFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return directFetch(input, init);
      if (url.origin === issuer) {
        assert.equal(url.pathname, "/api/internal/ds-identity/v1");
        const { grant: grantId, op } = JSON.parse(init.body);
        assert.equal(op, "introspect");
        assert.ok(grants.has(grantId));
        const grant = grants.get(grantId);
        return Response.json({ active: grant.active, iss: issuer, aud: "ds-production-v1", sub: grant.userId,
          grant_id: grantId, iat: now - 60, exp: now + 600, grant_version: 2, source_exp: now + 900 });
      }
      if (url.origin === "https://api-docs.deepseek.com") return new Response(syntheticDeepSeekUsdPricing());
      assert.equal(url.origin, "https://api.deepseek.com");
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer " + providerKey);
      if (url.pathname === "/user/balance") return Response.json({ is_available: true, balance_infos: [
        { currency: "CNY", total_balance: "20.00", granted_balance: "0.00", topped_up_balance: "20.00" },
      ] });
      assert.equal(url.pathname, "/chat/completions");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "deepseek-flash");
      assert.equal(body.thinking.type, "disabled");
      assert.equal(body.stream, false);
      const payload = JSON.parse(body.messages.at(-1).content);
      const history = Array.isArray(payload);
      const compressed = Array.isArray(payload.turns);
      const extract = payload.kind === "extract";
      dispatches.push({ kind: history ? "batch" : compressed ? "compression" : extract ? "memory" : "draft", payload });
      if (compressed && !reopenedWhileRunning) {
        assert.equal(payload.turns[0].prompt, nativeEarly);
        assert.equal(await statement("SELECT state FROM ds_context_compression_jobs WHERE conversation_id=?",
          olderJob.id).first("state"), "queued");
        await call("/api/history/" + focusedJob.id);
        reopenedWhileRunning = true;
        await statement("UPDATE ds_sessions SET expires_at=? WHERE token_digest=?", now - 1, owner.tokenDigest).run();
      }
      if (history && dispatches.filter(item => item.kind === "batch").length === 1) {
        await statement("UPDATE ds_wallet_spending_consent SET unlimited_budget=0,budget_micros=1,revision=revision+1 WHERE user_id=?",
          owner.userId).run();
      }
      const turn = compressed ? payload.turns[0] : null;
      const answer = extract ? { type: "create", layer: "profile", nature: "fact", confidence: "high", requiresConfirmation: false,
        newContent: queuedMemory, evidence: queuedMemory, factKey: "晚间阅读偏好" }
      : turn ? { entries: [{ kind: "continuity", text: turn.prompt,
        sources: [{ messageId: turn.messageId, attemptId: null, position: turn.position }] }] }
      : history ? { suggestions: payload.filter(item => item.speaker === "user").map(item => ({
        kind: "roleMemory", nature: "preference", source: item.id, evidence: item.text, content: item.text,
      })) } : { name: "合成角色", description: "用于核对已结算费用", personality: "", background: "",
        languageStyle: "自然回应", behavior: "", greeting: "" };
      return Response.json({ id: "task38-roles-" + dispatches.length, model: body.model,
        choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 45 },
      });
    });

    async function call(path, body, code = 200) {
      const response = await service.onRequest({ request: new Request(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { Cookie: "__Host-ds-session=" + owner.token, "X-DS-CSRF": "1", "X-DS-Account-Context": owner.context,
          ...(body === undefined ? {} : { Origin: origin, "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }), env, waitUntil() {} });
      const data = await response.json();
      assert.equal(response.status, code, JSON.stringify(data));
      return data;
    }

    const draft = await call("/api/roles/draft", { description: "我想要友善直接的聊天伙伴。".repeat(180), requestId: randomUUID() });
    assert.equal(draft.fields.name, "合成角色");
    assert.ok(dispatches[0].payload.description.length > 1500);
    const route = "/api/role-inheritance";
    const { run } = await call(route, { conversationIds: keys.map(key => seeded.locations.get(key).id), roleId: null, requestId: randomUUID() });
    assert.equal(run.status, "queued");
    await service.advanceInheritanceJobs(db, env);
    const paused = (await call(route + "/" + run.id)).run;
    assert.equal(paused.status, "paused");
    assert.equal(paused.error, "WALLET_BUDGET_INSUFFICIENT");
    assert.equal(paused.progress.batches, 1);
    assert.equal(dispatches.filter(item => item.kind === "batch").length, 1);
    assert.ok(Number(paused.progress.chargedMicros) > 0);

    const spending = (await call("/api/account/wallet/spending")).revision;
    await call("/api/account/wallet/spending", { budgetMicros: "0", revision: spending });
    await statement("UPDATE ds_role_inheritance_runs SET next_at=unixepoch() WHERE id=?", run.id).run();
    await statement("UPDATE ds_sessions SET expires_at=? WHERE token_digest=?", now - 1, owner.tokenDigest).run();
    await service.beginLogin(db, opaque(), null); // Retain the idle session until its grant expires.
    assert.equal(await service.readSession(db, owner.tokenDigest), null);
    await service.advanceInheritanceJobs(db, env);
    assert.equal(await service.readSession(db, owner.tokenDigest), null);
    assert.equal(await statement("SELECT expires_at FROM ds_sessions WHERE token_digest=?", owner.tokenDigest).first("expires_at"), now - 1);
    await statement("UPDATE ds_sessions SET expires_at=? WHERE token_digest=?", now + 600, owner.tokenDigest).run();
    let review = (await call(route + "/" + run.id)).run;
    assert.equal(review.status, "review");
    assert.equal(review.progress.processedSources, 5);
    assert.ok(review.progress.batches > 1);
    const analyzed = dispatches.filter(item => item.kind === "batch").flatMap(item => item.payload.map(row => row.text));
    assert.equal(analyzed.filter(text => text === early).length, 1);
    assert.ok(analyzed.some(text => text.includes("笔记序号 31")));
    assert.equal(analyzed.filter(text => text === alternateText).length, 1);
    let suggestions = review.suggestions;
    while (review.nextSuggestionOffset != null) {
      review = (await call(route + "/" + run.id + "?offset=" + review.nextSuggestionOffset)).run;
      suggestions = [...suggestions, ...review.suggestions];
    }
    assert.ok(suggestions.length > 24);
    await call(route + "/" + run.id + "/confirm", {
      fields: { name: "继承测试角色" },
      suggestions: suggestions.map(item => ({ id: item.id, content: item.content })),
    });
    assert.ok(await statement("SELECT count(*) AS count FROM ds_role_memories WHERE user_id=? AND deleted_at IS NULL", owner.userId).first("count") > 10);
    await call(route + "/" + run.id + "/undo", {});
    assert.equal(await statement("SELECT count(*) AS count FROM ds_role_memories WHERE user_id=? AND deleted_at IS NULL", owner.userId).first("count"), 0);
    assert.equal(await statement("SELECT count(*) AS count FROM chat_history_branch_messages WHERE branch_id=?", long.branchId).first("count"), 33);
    assert.equal(await statement("SELECT count(*) AS count FROM chat_history_branch_messages WHERE branch_id=?", alternateBranch).first("count"), 2);

    const native = seeded.locations.get("task38-pay-native-compression");
    focusedJob = native;
    const compression = { conversationId: native.id, branchId: native.branchId, revision: native.revision, beforePosition: 23 };
    await service.enqueueContextCompression(db, owner, compression);
    const spendingBeforeCompression = (await call("/api/account/wallet/spending")).revision;
    await call("/api/account/wallet/spending", { budgetMicros: "1", revision: spendingBeforeCompression });
    await service.advanceContextCompressionJobs(db, env);
    const jobState = () => statement("SELECT state,reason FROM ds_context_compression_jobs WHERE user_id=? AND branch_id=?",
      owner.userId, native.branchId).first();
    assert.deepEqual(await jobState(), { state: "paused", reason: "WALLET_BUDGET_INSUFFICIENT" });
    assert.equal(dispatches.filter(item => item.kind === "compression").length, 0);
    const resumedBudget = (await call("/api/account/wallet/spending")).revision;
    await call("/api/account/wallet/spending", { budgetMicros: "0", revision: resumedBudget });
    olderJob = seeded.locations.get("task38-memory-after-disconnect");
    await service.enqueueContextCompression(db, owner, { conversationId: olderJob.id, branchId: olderJob.branchId,
      revision: olderJob.revision, beforePosition: 2 });
    await statement("UPDATE ds_context_compression_jobs SET updated_at=unixepoch()-30 WHERE conversation_id=?", olderJob.id).run();
    await call("/api/history/" + native.id);
    assert.equal(await statement("SELECT next_at<=unixepoch() AS due FROM ds_context_compression_jobs WHERE conversation_id=?", native.id).first("due"), 1);
    grants.get(owner.grant).active = false;
    await service.advanceContextCompressionJobs(db, env);
    assert.deepEqual(await jobState(), { state: "paused", reason: "SESSION_INVALID" });
    assert.equal(dispatches.filter(item => item.kind === "compression").length, 0);
    grants.get(owner.grant).active = true;
    await call("/api/history/" + native.id);
    await statement("UPDATE ds_context_compression_jobs SET state='queued',next_at=unixepoch() WHERE conversation_id=?", olderJob.id).run();
    await service.advanceContextCompressionJobs(db, env);
    assert.ok(await statement("SELECT priority_at FROM ds_context_compression_jobs WHERE conversation_id=?", native.id).first("priority_at") > 0);
    assert.equal(await service.readSession(db, owner.tokenDigest), null);
    await service.advanceContextCompressionJobs(db, env);
    await service.advanceContextCompressionJobs(db, env);
    assert.deepEqual(await jobState(), { state: "done", reason: null });
    const compressionRequests = dispatches.filter(item => item.kind === "compression");
    assert.equal(compressionRequests.length, 2);
    assert.equal(compressionRequests[0].payload.turns[0].prompt, nativeEarly);
    const summary = await statement(`SELECT sm.through_position,c.funding,s.charged_micros FROM ds_context_summaries sm
      JOIN ds_intelligent_memory_tasks t ON t.usage_event_id=sm.usage_event_id
      JOIN ds_wallet_call_settlements s ON s.posting_id=t.settlement_id
      JOIN ds_supplier_calls c ON c.id=s.call_id
      WHERE sm.branch_id=? ORDER BY sm.revision DESC LIMIT 1`, native.branchId).first();
    assert.equal(summary.through_position, 22);
    assert.equal(summary.funding, "account_funded");
    assert.ok(summary.charged_micros > 0);

    await statement(`INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,
      started_at,lease_until,finished_at,outcome)
      SELECT id,?,?,'deepseek',1,1,'chat',unixepoch()-15,unixepoch()+60,unixepoch()-14,'completed'
      FROM chat_history_attempts WHERE conversation_id=?`, owner.userId, modelId, olderJob.id).run();
    await statement(`UPDATE ds_memory_automation_settings SET enabled_since='2000-01-01T00:00:00Z',confirm_new=0
      WHERE user_id=?`, owner.userId).run();
    await tick();
    assert.equal(dispatches.filter(item => item.kind === "memory").length, 0); // Before acceptance.
    await statement(`UPDATE chat_messages SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`, olderJob.message).run();
    await tick();
    const extracted = dispatches.filter(item => item.kind === "memory");
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].payload.source.text, queuedMemory);
    assert.equal(await statement(`SELECT state FROM ds_intelligent_memory_proposals WHERE source_message_id=?
      AND user_id=?`, olderJob.message, owner.userId).first("state"), "applied");
    await tick();
    assert.equal(dispatches.filter(item => item.kind === "memory").length, 1);
    await service.logout(db, owner.tokenDigest, null);
    await statement(`UPDATE ds_context_compression_jobs SET state='queued',next_at=unixepoch(),before_position=29
      WHERE conversation_id=?`, native.id).run();
    await tick();
    assert.deepEqual(await jobState(), { state: "paused", reason: "SESSION_INVALID" });
    assert.equal(dispatches.filter(item => item.kind === "compression").length, 2);

    const wallet = await statement("SELECT paid_micros,gift_micros FROM ds_wallet_split_balances WHERE owner_id=?", owner.userId).first();
    assert.ok(wallet.paid_micros < 888_000_000);
    assert.equal(wallet.gift_micros, 112_000_000);
    assert.equal(await statement("SELECT count(*) AS count FROM ds_unbilled_usage WHERE account_id=?", owner.userId).first("count"), 0);
    assert.equal(await statement("SELECT count(*) AS count FROM ds_wallet_funding_receipts WHERE user_id=?", owner.userId).first("count"), 0);
    assert.equal(await statement("SELECT count(*) AS count FROM ds_wallet_call_settlements s JOIN ds_wallet_holds h ON h.id=s.hold_id WHERE h.user_id=?",
      owner.userId).first("count"), dispatches.length);
    t.diagnostic(JSON.stringify({ batchCalls: review.progress.batches, compressionCalls: compressionRequests.length,
      totalSupplierCalls: dispatches.length, extracted: extracted.length, giftSpent: 0,
      paidMicrosSpent: 888_000_000 - wallet.paid_micros, syntheticOnly: true }));
  });
