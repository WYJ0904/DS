# DS

AI 聊天与资料空间，独立脱敏源码快照。 DS is an AI workspace for conversations and documents.

[官网](https://ds.thewyj.uk) · [Aeris](https://aeris.thewyj.uk/) · [GitHub](https://github.com/WYJ0904/DS) · [AGPL-3.0-only](LICENSE) · [署名](NOTICE) · [第三方](THIRD_PARTY_NOTICES.md) · [贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md)

[自建与离线验证](docs/SELF_HOSTING.md)包含本地启动、可选服务、独立部署与回归测试步骤。

Node.js 24.x 环境下执行 `npm ci`、`npm run build`、`npm run test:auth`。参照下方配置在自有 Pages 项目构建 API 和绑定独立的测试数据。

公开源码按需维护。分发前请核对第三方许可与独立素材的授权范围，线上版本可能与本仓库不同。

DS is a web AI workspace developed by [WYJ0904](https://thewyj.uk/).
This repository is a sanitized public snapshot with independent Git history.
It is not verified as the complete Corresponding Source of the
[hosted service](https://ds.thewyj.uk). Operators must offer the source
of the actual modified version to remote users where AGPL section 13 applies.

## License and attribution

[WYJ0904](https://www.thewyj.uk) 有权授权的原创程序代码采用 [AGPL-3.0-only](LICENSE)，允许个人和商业使用、修改、二次开发及分发。
按 [NOTICE](NOTICE) 第 7(b) 条要求保留版权、作者及[可点击的项目主页](https://www.thewyj.uk)，在适用的公开法律声明中展示。
分发或提供适用第 13 条的修改版网络服务时，请履行对应源代码义务。详见[署名与示例](ATTRIBUTION.md)及[第三方声明](THIRD_PARTY_NOTICES.md)。
源自 DeepSeek Chat Demo 的部分继续适用 [MIT 原文及版权声明](public/licenses/deepseek-chat-demo.txt)。公开快照不能作为线上服务完整对应源代码的证明。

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