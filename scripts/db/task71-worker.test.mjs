import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

test("Workerd signs shared storage requests once, rejects redirects and preserves pending releases", async t => {
  const issuer = "http://localhost:8787", origin = "http://localhost:8788";
  const secret = randomBytes(32).toString("base64url");
  const compatibilityDate = (await readFile("wrangler.jsonc", "utf8")).match(/"compatibility_date":\s*"(\d{4}-\d{2}-\d{2})"/u)[1];
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import { sharedUsage, flushStorage } from "./server/ds-files/shared-storage";
    export default { async fetch(request, env) {
      try {
        if (new URL(request.url).pathname === "/flush") {
          await flushStorage(env.DB, env, "fixture");
          return Response.json({done:true});
        }
        return Response.json(await sharedUsage(env.DB, env, { issuer:env.AERIS_ISSUER, subject:"owner" }));
      } catch { return new Response(null, { status:503 }); }
    } }
  ` }, platform:"neutral", mainFields:["module","main"], format:"esm", bundle:true, write:false });
  const calls = [];
  let redirect = true;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules:true, script:bundle.outputFiles[0].text, cf:false, compatibilityDate,
    d1Databases:{ DB:randomUUID() },
    bindings:{ DS_ENV:"local", DS_AUTH_ORIGIN:origin, AERIS_ISSUER:issuer, AERIS_CLIENT_ID:"storage-test",
      AERIS_CLIENT_SECRET:randomBytes(32).toString("base64url"), DS_AERIS_SSO_ENABLED:"true", DS_SHARED_STORAGE_SECRET:secret },
    async outboundService(req) {
      const body = await req.text();
      const nonce = req.headers.get("X-DS-Nonce");
      const proof = createHmac("sha256", secret).update(["ds-native-v1",issuer,origin,"storage-test",
        req.headers.get("X-DS-Time"),nonce,body].join("\n")).digest("base64url");
      const { action, operationId } = JSON.parse(body);
      calls.push({ url:req.url, method:req.method, action, nonce, valid:proof===req.headers.get("X-DS-Proof") });
      if (redirect) return Response.redirect("https://redirect.invalid/other",307);
      return Response.json(action==="release" ? { version:"storage.v1", operationId, state:"released" }
        : { version:"storage.v1", capacityBytes:100, usedBytes:20, reservedBytes:3, overBytes:0 });
    }
  }));
  t.after(()=>mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.exec("CREATE TABLE ds_storage_control(id INTEGER,enabled INTEGER); INSERT INTO ds_storage_control VALUES(1,1)");
  await db.exec("CREATE TABLE ds_storage_staff(subject TEXT,revision INTEGER,active INTEGER,synced INTEGER)");
  await db.exec("CREATE TABLE ds_storage_operations(operation_id TEXT,user_id TEXT,subject TEXT,domain TEXT,bytes INTEGER,state TEXT,synced INTEGER,retry_at INTEGER)");
  await db.exec("INSERT INTO ds_storage_operations VALUES('fixture-op','fixture','owner','library',20,'released',0,0)");
  const get = path => mf.dispatchFetch("http://localhost"+path);
  assert.equal((await get("/usage")).status,503);
  assert.equal(calls.length,1);
  assert.equal((await get("/flush")).status,200);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_storage_operations WHERE synced=0 AND retry_at>0").first("n"),1);
  redirect=false;
  const response=await get("/usage");
  assert.equal(response.status,200);
  assert.equal((await response.json()).usedBytes,20);
  await db.exec("UPDATE ds_storage_operations SET retry_at=0");
  assert.equal((await get("/flush")).status,200);
  assert.equal(await db.prepare("SELECT count(*) n FROM ds_storage_operations").first("n"),0);
  assert.deepEqual(calls.map(c=>c.action),["summary","release","summary","release"]);
  assert.ok(calls.every(c=>c.valid && c.method==="POST" && c.url===issuer+"/api/internal/ds-storage/v1"));
  assert.equal(new Set(calls.map(c=>c.nonce)).size,4);
});
