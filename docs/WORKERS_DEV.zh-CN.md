# 用 GitHub Actions 部署到 workers.dev

这个 fork 支持在已有的 Cloudflare Workers 免费账户上运行。GitHub 负责检查、发布和登录，Cloudflare 运行应用并存放数据。不需要改 DNS，也不使用 GitHub Pages。生产部署不会更改套餐。

## 日常发布

1. 检查 `main` 上的变动，尤其是工作流、脚本、依赖和新迁移。
2. 打开仓库的 **Actions → Self-host PVUV → Run workflow**，选择 `main`。默认只做检查。勾选 **Publish** 才会创建或复用资源、应用未执行的 D1 迁移并发布五个 Worker。推送代码不会自动发布。
3. 登录 `https://pvuv-console.<子域>.workers.dev/login`，打开 `/health`，运行自检。检查测试事件是否写入数据库。首次小时汇总前可能有提醒。
4. 在站点列表添加要统计的域名，在目标网站粘贴控制台生成的代码。保留 `data-site` 和 `data-api`。自检站点与业务站点分开。

公开服务是 `pvuv-console`、`pvuv-ingest`、`pvuv-api`。后两者分别提供 `/in` 和 `/v`，以及 `/v1/` 查询接口。查询接口使用控制台生成的访问令牌。后台的 `pvuv-consumer` 订阅队列，`pvuv-cron` 在每小时第 5 分钟和每天 UTC 03:30 运行。预览网址关闭。

## 首次配置与维护

- 为 GitHub 环境 `pvuv-production` 添加 **Selected branches and tags** 规则，仅允许分支 `main`。部署工作流只接受个人仓库所有者触发。不要将密钥或生成配置提交到仓库。
- 确认账户里没有其他项目使用同名 Worker、D1 数据库 `pvuv-db`、KV 命名空间 `pvuv-blocklist` 和 `pvuv-site-config`、队列 `pvuv-ingest` 和 `pvuv-ingest-dlq`。后续发布会复用这些资源。
- 为自己的控制台注册 GitHub OAuth App，回调地址为 `https://pvuv-console.<子域>.workers.dev/api/auth/github/callback`。不要启用通配符。
- 在环境 Secrets 中配置以下内容。

| 名称 | 用途 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 目标账户 |
| `CLOUDFLARE_API_TOKEN` | 该账户的 Workers Scripts、D1、Workers KV Storage、Queues 写入权限，无需 DNS 权限 |
| `PVUV_WORKERS_SUBDOMAIN` | 账户子域名，不含 `.workers.dev` |
| `PVUV_ADMIN_EMAIL` | 管理员的 GitHub 主邮箱，必须已验证 |
| `PVUV_GH_CLIENT_ID`、`PVUV_GH_CLIENT_SECRET` | 上述 OAuth App 的标识和密钥 |
| `PVUV_HMAC_KEY` | 随机生成的独立共享密钥，至少 32 字节熵，使用 base64url 编码 |

换 GitHub 主邮箱时请同步更新 `PVUV_ADMIN_EMAIL` 并重新发布。更换 HMAC 密钥会影响现有会话和访问令牌。部署令牌可在 Cloudflare 账户设置里撤销，撤销后现有服务继续运行，下次发布前要更新 GitHub 中对应的 Secret。

本地可用 Node.js 22 运行 `npm ci`、`npm run typecheck`、`node scripts/check-free-plan.mjs` 和 `node scripts/workers-dev.mjs --dry-run`。试构建使用示例地址，不要单独上传它的 SDK。正式发布会重新构建并校验地址。

检查脚本在独立的本地 D1 上执行全部迁移，模拟 4 个小站点运行小时汇总和每日分析，检查 D1 调用次数、告警和重复执行的结果。实际用量还取决于数据量、触发的判定规则和存储分区。此测试不模拟云端 CPU 时间上限。

请留意 [Queues 免费额度](https://developers.cloudflare.com/queues/platform/pricing/)、[Workers 资源上限](https://developers.cloudflare.com/workers/platform/limits/) 和 [D1 限制](https://developers.cloudflare.com/d1/platform/limits/)。队列读取、写入和删除分别计数，一次访问可能产生多个事件。免费额度与账户内其他应用共用。
