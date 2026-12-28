# DS 自建与离线验证

## 启动一个独立实例

使用 Node.js 24.x 和 npm。在全新检出目录中运行以下命令。Wrangler 随锁文件安装，本地模拟无需登录 Cloudflare。首次构建使用空配置，不需要调用模型或发送邮件。

```sh
npm ci
npm run check:pages-config
npm run typecheck
npm run lint
npm run build:api
npm run check:db-schema
npm run db:migrate:local
npm run dev
```

`npm run dev` 先执行 Web 构建，再启动 Pages。访问 [本地首页](http://127.0.0.1:18996/)。在第二个终端进入同一目录，执行 `npm run check:http`，核对页面、未登录的聊天请求、服务状态和许可证。若端口已被占用，请先确认进程归属。单独运行 `npm run dev:ui` 仅启动 Vite，无法验证 API。

D1 迁移脚本仅操作本项目的本地 `DB`，迁移记录保存在 `.wrangler/state`。升级已有实例前先备份并在隔离副本验证迁移与恢复。不要把本地状态目录、用户导出、发信记录或支付凭据提交到 Git。

## 配置可选服务

[.env.example](../.env.example) 列出常用字段。只把需要的本地变量写入未跟踪的 `.dev.vars`，重启 Pages 后生效。保留 `DS_ENV=local`。密钥只可供服务端读取，禁止写入 Vite 前端环境变量。

| 功能 | 配置与边界 |
| --- | --- |
| Aeris 登录 | 默认关闭。自有兼容身份服务准备就绪后，设置 `DS_AERIS_SSO_ENABLED=true`，将 `DS_AUTH_ORIGIN` 设为本地 DS 的完整源，将 `AERIS_ISSUER` 设为另一个回环源。两个源均不带路径或尾斜杠。双方登记同一个独立 `AERIS_CLIENT_ID` 与 `AERIS_CLIENT_SECRET`（43 至 128 位 URL 安全字符）。参见 [登录校验](../server/auth/native-aeris.ts)。 |
| 模型 | 默认不提供密钥。按选择的供应商和路由配置服务端凭据、模型权限、计价及预算。设置单个密钥不会自动开放付费功能。先用合成数据验证失败、限额和退款路径。 |
| 文件与历史导入 | 按需绑定独立私有 R2 存储 `DS_CHAT_FILE_STAGING`、`DS_HISTORY_IMPORT_BUCKET` 和 `DS_HISTORY_IMPORT_ORIGINAL_BUCKET`。分别设置访问范围和清理策略。 |
| 邮件与计费 | 邮件 Worker 需要自有发件地址、服务绑定和投递权限。计费 Worker 模板无定时任务。示例二维码仅供合成测试，不能收款。 |

## 部署到自有环境

1. 为测试环境建立独立 Pages、D1 及所需 Worker、R2。保留仓库模板的禁用状态，在独立的私有配置中填写自己的资源标识和绑定。Web 构建命令为 `npm run build`，输出目录为 `dist`，API 由根目录 `functions` 提供。单独上传静态文件不会包含 API。
2. 将迁移按顺序应用到空的测试数据库。通过服务端 Secret 配置凭据。检查自有域名、允许的请求源、回调、身份签发方、会话与跨域限制。部分正式环境检查绑定原服务，需为自建环境实现等价的明确校验，不能直接开启生产标志或删除校验。账户、钱包等外链也应换为自己的入口，网页域名与身份签发方应分别维护。
3. 发布前核对隐私与服务条款、支付说明、支持方式和品牌。验证隔离账户登录与退出、数据归属、文件清理、故障恢复及授权范围。存在网络交互的适用修改版应在服务内向用户显著提供该版本的完整对应源代码，并保留[署名](../ATTRIBUTION.md)和[第三方声明](../THIRD_PARTY_NOTICES.md)。

## 回归测试

完成 Web 构建后运行以下命令。测试使用本地模拟或隔离数据库，不需要真实付款。

```sh
npm run test:auth
npm run test:db
node --test scripts/billing/task26-usage-meters.test.mjs
```

认证套件中的浏览器测试需要将 `DS_TASK11_PLAYWRIGHT` 指向本地 Playwright 模块入口文件，`DS_TASK11_CHROMIUM` 指向 Chromium 可执行文件。缺少任一项时该用例会跳过。钱包测试使用[只读对账查询](task68/reconcile.sql)，计量用例只读取[离线计数样本](task25/MODEL_USAGE_EVIDENCE.md)。这些测试不验证真实供应商、发信、支付或线上部署。
