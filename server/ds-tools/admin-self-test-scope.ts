import { formalDsOrigin } from "../auth/native-aeris";

const scopedAdminToolSelfTest = Symbol("scoped-admin-tool-self-test");
const scopedSponsoredTools = Symbol("scoped-sponsored-tools");
export const adminToolSelfTestHeader = "X-DS-Admin-Tool-Self-Test";

type AdminToolActor = { userId: string; tokenDigest: string };

export interface AdminSelfTestEnvironment {
  DS_ENV?: string;
  DS_AUTH_ORIGIN?: string;
  DS_ADMIN_REAL_TOOLS_ENABLED?: string;
  DS_ADMIN_REAL_TOOLS_POLICY?: string;
  DS_ADMIN_REAL_TOOLS_READ_HOSTS?: string;
  DS_PLATFORM_SPONSORED_TOOLS_ENABLED?: string;
  DS_PLATFORM_USAGE_ONLY?: string;
  [scopedAdminToolSelfTest]?: Readonly<AdminToolActor>;
  [scopedSponsoredTools]?: Readonly<AdminToolActor>;
}

export function adminToolSelfTestOpen(env: AdminSelfTestEnvironment) {
  return env.DS_ENV === "production" && env.DS_AUTH_ORIGIN === formalDsOrigin && env.DS_ADMIN_REAL_TOOLS_ENABLED === "true"
    && !sponsoredToolTrialOpen(env);
}

export function sponsoredToolTrialOpen(env: AdminSelfTestEnvironment) {
  return env.DS_ENV === "production" && env.DS_AUTH_ORIGIN === formalDsOrigin
    && (env.DS_PLATFORM_USAGE_ONLY === "true" || env.DS_PLATFORM_SPONSORED_TOOLS_ENABLED === "true");
}

export function withSponsoredToolScope<T extends AdminSelfTestEnvironment>(env: T, actor: AdminToolActor): T {
  if (!sponsoredToolTrialOpen(env)) return env;
  return { ...env, [scopedSponsoredTools]: Object.freeze({ userId: actor.userId, tokenDigest: actor.tokenDigest }) };
}

export function hasSponsoredToolScope(env: AdminSelfTestEnvironment, actor?: AdminToolActor) {
  const scope = env[scopedSponsoredTools];
  return sponsoredToolTrialOpen(env) && Boolean(scope
    && (!actor || (scope.userId === actor.userId && scope.tokenDigest === actor.tokenDigest)));
}

/** Only server code can carry this claim, after resolving the current admin and live tool runtime. */
export function withAdminToolSelfTestScope<T extends AdminSelfTestEnvironment>(env: T, actor: AdminToolActor): T {
  if (!adminToolSelfTestOpen(env)) return env;
  return { ...env, [scopedAdminToolSelfTest]: Object.freeze({ userId: actor.userId, tokenDigest: actor.tokenDigest }) };
}

export function hasAdminToolSelfTestScope(env: AdminSelfTestEnvironment, actor?: AdminToolActor) {
  const scope = env[scopedAdminToolSelfTest];
  return adminToolSelfTestOpen(env) && Boolean(scope
    && (!actor || (scope.userId === actor.userId && scope.tokenDigest === actor.tokenDigest)));
}
