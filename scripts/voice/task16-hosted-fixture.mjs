import application from "./application.js";
import { authorizePreview, browserGrant, syntheticClient, syntheticIssuer } from "./preview-access.mjs";

const identityEndpoint = syntheticIssuer + "/api/internal/ds-identity/v1";
globalThis.fetch = async (target, init) => {
  const url = new URL(typeof target === "string" ? target : target.url ?? target);
  if (url.href !== identityEndpoint || init?.method !== "POST" ||
    new Headers(init.headers).get("X-DS-Client") !== syntheticClient) {
    // The isolated Worker never passes outbound requests to real services.
    return new Response(null, { status: 502 });
  }
  const { op, grant } = JSON.parse(init.body);
  const claims = await browserGrant(grant, op === "revoke");
  if (op === "introspect") {
    return Response.json(claims
      ? { ...claims, active: true, iss: syntheticIssuer, aud: syntheticClient }
      : { active: false });
  }
  if (op === "revoke" && claims) return Response.json({ revoked: true });
  return Response.json({ error: "AERIS_ACCOUNT_PREVIEW_RESTRICTED" }, { status: 403 });
};

export default {
  fetch(request, env, context) {
    return authorizePreview(request, env, context, application);
  },
};
