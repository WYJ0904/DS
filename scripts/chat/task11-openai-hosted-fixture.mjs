import application from "./application.js";
import { authorizePreview, browserGrant } from "./preview-access.mjs";
import {
  eligibilityOrigin, fixtureAnswer, fixtureApiKey, fixtureOrganization, fixtureProject, fixtureSummary, origin, syntheticClient, syntheticIssuer,
} from "./task11-openai-preview-contract.mjs";

const identityEndpoint = syntheticIssuer + "/api/internal/ds-identity/v1";
const modelsEndpoint = "https://api.openai.com/v1/models";
const responsesEndpoint = "https://api.openai.com/v1/responses";
const reviewed = ["gpt-6.2-sol", "gpt-6.2-astra"];
const listed = [...reviewed, "text-embedding-3-small", "whisper-1", "synthetic-unknown-model"];
const modes = ["standard", "pro"];

function supplierError(status, code) {
  return Response.json({ error: { type: "synthetic_fixture", code } }, { status });
}

function modelList() {
  return Response.json({ object: "list", data: listed.map(id => ({ id, object: "model", created: 1, owned_by: "synthetic" })) });
}

function delayed(opening, remainder, signal) {
  const encoder = new TextEncoder();
  let timer, abort;
  return new ReadableStream({
    start(controller) {
      function release() {
        clearTimeout(timer);
        if (abort) signal?.removeEventListener("abort", abort);
      }
      abort = () => {
        release();
        controller.error(new DOMException("synthetic abort", "AbortError"));
      };
      if (signal?.aborted) return abort();
      controller.enqueue(encoder.encode(opening));
      timer = setTimeout(() => {
        release();
        controller.enqueue(encoder.encode(remainder));
        controller.close();
      }, 8_000);
      signal?.addEventListener("abort", abort, { once: true });
    },
    cancel() {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    },
  });
}

function responses(init, headers) {
  let body;
  try { body = JSON.parse(init.body); }
  catch { return supplierError(422, "fixture_invalid_json"); }
  if (!reviewed.includes(body.model) || body.stream !== true || body.store !== false || body.truncation !== "disabled" ||
    body.service_tier !== "default" || body.prompt_cache_options?.ttl !== "30m" || body.tools !== undefined ||
    body.previous_response_id !== undefined || body.conversation !== undefined ||
    headers.get("OpenAI-Organization") !== fixtureOrganization || headers.get("OpenAI-Project") !== fixtureProject ||
    !Number.isInteger(body.max_output_tokens) || body.max_output_tokens < 16 || !Array.isArray(body.input) ||
    body.input.length < 1 || body.input.some(item => !["developer","user","assistant"].includes(item?.role) || typeof item.content !== "string") ||
    (body.reasoning?.mode !== undefined && !modes.includes(body.reasoning.mode))) {
    return supplierError(422, "fixture_contract_rejected");
  }
  const prompt = body.input.at(-1).content;
  if (prompt.includes("OPENAI_PREVIEW_401")) return supplierError(401, "invalid_api_key");
  if (prompt.includes("OPENAI_PREVIEW_403")) return supplierError(403, "permission_denied");
  if (prompt.includes("OPENAI_PREVIEW_429")) return supplierError(429, "insufficient_quota");
  if (prompt.includes("OPENAI_PREVIEW_503")) return supplierError(503, "server_error");
  const id = "resp_synthetic_" + crypto.randomUUID();
  const frame = (type, content) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...content }) + "\n\n";
  const service = { id, object:"response", model:body.model, service_tier:"default" };
  const start = frame("response.created", { response: { ...service, status:"in_progress" } });
  const thinking = body.reasoning?.summary === "auto"
    ? frame("response.reasoning_summary_text.delta", { delta:fixtureSummary + "（" + (body.reasoning.mode ?? "standard") + "）" })
    : "";
  const opening = start + thinking + frame("response.output_text.delta", { delta:fixtureAnswer + "已回复。" });
  const usage = { input_tokens:40, input_tokens_details:{cached_tokens:4,cache_write_tokens:2,
    cache_write_tokens_details:{ttl_30m_tokens:2,ttl_12h_tokens:0}}, output_tokens:18,
    output_tokens_details:{reasoning_tokens:3}, total_tokens:58 };
  const type = prompt.includes("OPENAI_PREVIEW_INCOMPLETE") ? "incomplete" : "completed";
  const terminal = { ...service, status:type, usage, ...(type==="incomplete" ? { incomplete_details:{reason:"max_output_tokens"} } : {}) };
  const rest = frame("response.output_text.delta", { delta:"隔离模型及费用账本已运行。" }) + frame("response." + type, { response:terminal });
  const stream = prompt.includes("OPENAI_PREVIEW_SLOW") ? delayed(opening, rest, init.signal) : opening + rest;
  return new Response(stream, { headers:{ "Content-Type":"text/event-stream", "x-request-id":"req_synthetic_" + crypto.randomUUID() } });
}

globalThis.fetch = async (target, init) => {
  const url = new URL(typeof target === "string" ? target : target.url ?? target);
  const headers = new Headers(init?.headers);
  if (url.href === identityEndpoint && init?.method === "POST" && headers.get("X-DS-Client") === syntheticClient) {
    const { op, grant } = JSON.parse(init.body);
    const claims = await browserGrant(grant, op === "revoke");
    if (op === "introspect") return Response.json(claims
      ? { ...claims, active:true, iss:syntheticIssuer, aud:syntheticClient }
      : { active:false });
    if (op === "revoke" && claims) return Response.json({ revoked:true });
    return new Response(null,{ status:403 });
  }
  if (url.href === modelsEndpoint || url.href === responsesEndpoint) {
    if (headers.get("Authorization") !== "Bearer " + fixtureApiKey) return supplierError(401, "invalid_api_key");
    if (url.href === modelsEndpoint && init?.method === "GET") return modelList();
    if (url.href === responsesEndpoint && init?.method === "POST") return responses(init, headers);
    return supplierError(405, "fixture_method");
  }
  // The isolated Worker terminates every outbound request at a synthetic endpoint.
  return new Response(null, { status:502 });
};

// The fixture keeps the public gate on the real Preview hostname. After login,
// API requests enter the existing Task 10 synthetic eligibility contract.
const scopedApplication = {
  fetch(request, env, context) {
    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith("/api/")) return application.fetch(request, env, context);
    const headers = new Headers(request.headers);
    const source = headers.get("Origin");
    if (incoming.origin !== origin || (source !== null && source !== origin) ||
      headers.get("Sec-Fetch-Site") === "cross-site" ||
      /^\/api\/(?:ds-ownership|ds-merge-preview|ds-account-merge)/u.test(incoming.pathname)) {
      return new Response(null, { status: 403 });
    }
    if (source !== null) headers.set("Origin", eligibilityOrigin);
    const relay = new URL(eligibilityOrigin);
    relay.pathname = incoming.pathname;
    relay.search = incoming.search;
    const projected = new Request(new Request(relay, request), { headers });
    return application.fetch(projected, {
      ...env, DS_AUTH_ORIGIN: eligibilityOrigin, DS_OWNERSHIP_ENABLED: "true", DS_MERGE_PREVIEW_ENABLED: "true",
    }, context);
  },
};

export default {
  fetch(request, env, context) {
    return authorizePreview(request, env, context, scopedApplication);
  },
};
