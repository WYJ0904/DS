# DS

DS is a web AI-workspace project developed by WYJ0904. This repository is a
sanitized source snapshot of the application. It does not contain deployment
credentials, live data, internal operations, private Git history, or production
acceptance evidence.

- Official DS service: https://ds.thewyj.uk
- Author and project directory: https://www.thewyj.uk (planned project portal)
- Source license: [AGPL-3.0-only](LICENSE)
- Attribution: [ATTRIBUTION.md](ATTRIBUTION.md)
- Third-party notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## Local development

Requirements: Node.js 24.x, npm, and a local Wrangler/D1 environment.

    npm ci
    npm run check:pages-config
    npm run typecheck
    npm run build
    npm run build:api
    npm run db:migrate:local
    npm run dev

Open the local address printed by Wrangler (the example dev port is 18996).
For front-end development alone, use npm run dev:ui.

The default setup does not contain real provider credentials or a live Aeris
identity registration. Login, paid generations, email delivery, storage and
other externally integrated services require an independently configured
deployment and may be unavailable in local mode. Use your own D1 databases,
provider keys, and identity service. Use .env.example only as a reference, and
keep real secrets outside source control. Do not reuse production credentials
or data from the original project.

## Deployment boundaries

The Wrangler configuration is a safe local template. Preview endpoints are
reserved example domains and integrations are disabled; the D1 identifiers are
placeholders. Production remains disabled in the main configuration, and the
example worker configs have no live routes or actual remote database IDs. Do
not deploy them as-is: create your own resources, supply the relevant secrets
through Wrangler, configure your own email sender and review the identity,
origin and authorization fences in the application source. Some official
service-specific production gates intentionally remain restricted to the
original service; a self-hosted production fork must configure its own
equivalent identity and authorization boundaries rather than weakening them.

Synthetic test assets are not valid payment destinations. Never use them for
real transactions or substitute live QR codes into this repository. The original public-facing
privacy/service/payment policy documents are retained because the frontend imports them;
operators of forks must review and adapt their own policies and support contact.

## Tests

Run npm run check:pages-config, npm run lint, npm run typecheck, and
npm run test:db / npm run test:auth with local test fixtures. Browser tests
may require a separate local Chromium/Playwright installation. Historical
hosted acceptance, direct production operations and deployment automation are
intentionally not included in this sanitized release.
