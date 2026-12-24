import { randomBytes,randomUUID } from "node:crypto";
import { build } from "esbuild";
import { Miniflare,convertV4MiniflareOptions } from "miniflare";
import { applyFixtureMigrations } from "./task27/schema.mjs";
import { fileURLToPath } from "node:url";

// Explicitly requested by the paired Aeris browser fixture. No remote API or live bindings.
export async function attachSummary(env){
  const entry=fileURLToPath(new URL("../../server/ds-admin/operations.ts",import.meta.url));
  const bundle=await build({entryPoints:[entry],format:"esm",bundle:true,write:false});
  const {operationsRoute}=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const mf=new Miniflare(convertV4MiniflareOptions({
    modules:true,script:"export default {}",cf:false,compatibilityDate:"2026-11-18",
    d1Databases:{DB:randomUUID()},outboundService(){throw Error("offline");}
  }));
  const original=globalThis.fetch;
  try {
    const DB=await mf.getD1Database("DB");
    await applyFixtureMigrations(DB);
    await DB.exec("INSERT INTO users(id,status) VALUES('fixture','active')");
    await DB.exec("INSERT INTO ds_generation_events(id,user_id,model_id,provider,model_revision,credential_revision,purpose,started_at,lease_until,finished_at,outcome) VALUES('gen','fixture','model','deepseek',1,1,'chat',unixepoch()-86400,unixepoch()-86310,unixepoch()-86399,'completed')");
    const issuer="http://localhost:8787",origin="http://localhost:8788";
    const client=randomBytes(32).toString("base64url"),secret=randomBytes(32).toString("base64url");
    const target={DB,DS_ENV:"local",DS_AUTH_ORIGIN:origin,AERIS_ISSUER:issuer,AERIS_CLIENT_ID:"ops-test",
      AERIS_CLIENT_SECRET:client,DS_AERIS_SSO_ENABLED:"true",DS_OPERATIONS_SECRET:secret,DS_OPERATIONS_ENABLED:"true"};
    Object.assign(env,{AERIS_DS_SSO_ENABLED:"true",AERIS_DS_SSO_ISSUER:issuer,AERIS_DS_SSO_ORIGIN:origin,
      AERIS_DS_SSO_CLIENT_ID:"ops-test",AERIS_DS_SSO_CLIENT_SECRET:client,DS_OPERATIONS_ENABLED:"true",DS_OPERATIONS_SECRET:secret});
    globalThis.fetch=(url,init)=>{
      if(url!==origin+"/api/internal/aeris-operations/v1") throw Error("unexpected outbound request");
      return operationsRoute(new Request(url,init),target);
    };
    return async()=>{globalThis.fetch=original;await mf.dispose();};
  } catch(error){await mf.dispose();throw error;}
}
