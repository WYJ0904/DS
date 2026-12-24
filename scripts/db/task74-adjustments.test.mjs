import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID, createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";

const { outputFiles } = await build({
  stdin: { contents: `export * from "./server/ds-wallet/store"; export * from "./server/ds-wallet/ledger";
    export {sharedWalletRoute} from "./server/ds-wallet/shared";`,
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts" },
  bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], write: false,
});
const wallet = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
const digest = value => createHash("sha256").update(value).digest("hex");
const cash = (numerator, denominator = 10000) => ({
  currency: { code: "CNY", minorUnitExponent: 2 }, minorUnits: { numerator: String(numerator), denominator: String(denominator) },
});

test("Task74 adjustment contract on synthetic isolated D1", async t => {
  const app = new Miniflare(convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-11-18",
    d1Databases: { DB: randomUUID() }, script: "export default {fetch(){return new Response(null,{status:404})}}",
    outboundService() { throw Error("Isolated wallet tests may not make external requests"); },
  }));
  t.after(() => app.dispose());
  const db = await app.getD1Database("DB");
  await applyFixtureMigrations(db);
  async function actor(label) {
    const userId = "synthetic-" + label, token = randomBytes(32).toString("base64url");
    const tokenDigest = createHash("sha256").update(token).digest("base64url"), grantId = randomBytes(32).toString("base64url");
    const issuedAt = Math.floor(Date.now() / 1000), expiresAt = issuedAt + 600;
    const issuer = "http://127.0.0.1:8381";
    await db.batch([
      db.prepare("INSERT INTO users(id,status) VALUES(?,'active')").bind(userId),
      db.prepare("INSERT INTO aeris_identities VALUES(?,?,?)").bind(issuer, userId, userId),
      db.prepare("INSERT INTO ds_sessions(token_digest,user_id,issuer,subject,grant_id,created_at,expires_at)"
        + " VALUES(?,?,?,?,?,?,?)").bind(tokenDigest, userId, issuer, userId, grantId, issuedAt, expiresAt),
    ]);
    return { userId, tokenDigest, token, grantId, issuer, issuedAt, expiresAt };
  }
  const [owner, finance, admin] = await Promise.all(["owner", "finance", "admin"].map(actor));
  await db.batch([
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_adjust) VALUES(?,'admin',1)").bind(finance.userId),
    db.prepare("INSERT INTO ds_access_roles(user_id,role,billing_reconcile) VALUES(?,'admin',1)").bind(admin.userId),
  ]);
  const post = (input, staff = finance) => wallet.postWalletCorrection(db, staff, input);
  const audit = (businessRef, details) => ({ operationKey: "op:" + businessRef, businessRef,
    evidenceDigest: digest("synthetic:" + businessRef), ownerId: owner.userId, reason: "Isolated correction fixture", ...details });
  const adjust = (name, direction, amount) => audit(name, { kind: "adjustment", direction, amountMicros: String(amount) });
  const reverse = (name, id) => audit(name, { kind: "reversal", sourcePostingId: id });
  async function reserve(usageEventId, maximum) {
    return wallet.reserveFundedUsage(db, owner, { activity: "chat", usageEventId, operationKey: "chat:" + usageEventId,
      maximum: cash(maximum), quoteDigest: digest(usageEventId), priceVersionIds: ["synthetic-price"], expiresAt: Date.now() + 60_000 });
  }
  const gift = (name,direction,n) => audit(name,{kind:"gift",direction,amountMicros:String(n)});
  const split = () => db.prepare("SELECT paid_micros,gift_micros,reserved_micros FROM ds_wallet_split_balances WHERE owner_id=?").bind(owner.userId).first();
  const grant=gift("grant","credit",900);
  assert.equal((await post(grant,admin)).status,"denied_or_conflicting");
  assert.equal((await post({...grant,ownerId:finance.userId})).status,"denied_or_conflicting");
  const grants=await Promise.all(Array.from({length:5},()=>post(grant)));
  assert.equal(grants[0].status,"posted");
  assert.ok(grants.every(r=>r.postingId===grants[0].postingId));
  assert.equal((await post({...grant,amountMicros:"901"})).status,"denied_or_conflicting");
  const expiry=await db.prepare("SELECT l.expires_at-p.created_at AS delta FROM ds_wallet_gift_lots l JOIN ds_wallet_postings p ON l.id='grant:'||p.id WHERE p.id=?").bind(grants[0].postingId).first("delta");
  assert.equal(expiry,90*86400000);
  assert.equal((await post(adjust("fund","credit",1000))).status,"posted");
  const balance=(paid,gift,reserved)=>({paid_micros:paid,gift_micros:gift,reserved_micros:reserved});
  assert.deepEqual(await split(),balance(1000,900,0));
  const hold=await reserve("locked",800);
  assert.equal(hold.status,"reserved");
  const issuer=owner.issuer, target="http://127.0.0.1:8380", client="wallet-test";
  const secret=randomBytes(32).toString("base64url");
  const body=JSON.stringify({subject:owner.userId,issuer,action:"reserve",business:"resource",operationId:"aeris-reserved",
    amountMicros:800,orderId:"order:test",quoteId:"quote:test",expiresAt:Date.now()+60000});
  const time=String(Math.floor(Date.now()/1000));
  const proof=createHmac("sha256",secret).update(["ds-shared-wallet-v1",issuer,target,client,time,body].join("\n")).digest("base64url");
  const request=new Request(target+"/api/internal/aeris-wallet/v1",{method:"POST",body,headers:{
    "Content-Type":"application/json","X-DS-Client":client,"X-DS-Time":time,"X-DS-Proof":proof}});
  const response=await wallet.sharedWalletRoute(request,{DB:db,DS_ENV:"local",DS_AERIS_SSO_ENABLED:"true",DS_AUTH_ORIGIN:target,AERIS_ISSUER:issuer,
    AERIS_CLIENT_ID:client,AERIS_CLIENT_SECRET:randomBytes(32).toString("base64url"),
    DS_SHARED_WALLET_ENABLED:"true",DS_SHARED_WALLET_SECRET:secret,DS_WALLET_CHARGING_ENABLED:"true"});
  const booked=await response.json();
  assert.equal(booked.giftMicros,800,JSON.stringify(booked));
  assert.deepEqual(await split(),balance(1000,900,1600));
  assert.equal((await post(adjust("over-paid-hold","debit",201))).status,"insufficient_balance");
  assert.equal((await post(gift("over","debit",101))).status,"insufficient_balance");
  assert.equal((await post(adjust("cash-over","debit",1001))).status,"insufficient_balance");
  const r=await post(gift("unlocked","debit",100));
  assert.equal(r.status,"posted");
  assert.deepEqual(await split(),balance(1000,800,1600));
  const undo=reverse("compensate",r.postingId);
  const restored=await post(undo);
  assert.equal(restored.status,"posted");
  assert.deepEqual(await post(undo),restored);
  assert.deepEqual(await split(),balance(1000,900,1600));
  assert.equal((await db.prepare("SELECT count(*) AS n FROM ds_wallet_gift_lots").first("n")),1);
  assert.equal((await post(reverse("compensate-again",r.postingId))).status,"source_conflict");
  for(const amountMicros of ["-5","0","0.1","1000000000000001",1]){
    assert.equal((await post({...grant,amountMicros})).status,"invalid");
  }
  await db.prepare("UPDATE ds_sessions SET created_at=unixepoch()-3600 WHERE token_digest=?").bind(finance.tokenDigest).run();
  assert.equal((await post(grant)).status,"denied_or_conflicting");
  await db.prepare("UPDATE ds_sessions SET created_at=unixepoch() WHERE token_digest=?").bind(finance.tokenDigest).run();
  assert.deepEqual(await post(grant),grants[0]);
  await db.prepare("UPDATE ds_access_roles SET billing_adjust=0 WHERE user_id=?").bind(finance.userId).run();
  assert.equal((await post(grant)).status,"denied_or_conflicting");
  assert.deepEqual((await db.prepare("PRAGMA foreign_key_check").all()).results,[]);
});
