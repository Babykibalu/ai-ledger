# AI Ledger — PROJECT_STATE（断点交接总表）

iPhone 快捷指令 + AI 自动记账 PWA。技术栈：Cloudflare Workers + Hono + D1 + Vite/React/Tailwind v4（静态资源由同一 Worker 托管）。

## 路线图

| 期 | 内容 | 状态 |
| :-- | :-- | :-- |
| 1 | 工程地基、D1 迁移、共享契约、交接总表 | ✅ 完成 |
| 2 | 后端 Worker（`src/`）：鉴权、ingest（AI 解析 + 规则 + 去重）、交易 CRUD、统计、订阅识别、设置、助手、测试 | ✅ 完成 |
| 3 | 前端 PWA（`web/`）：登录、账单列表、录入、统计图、待审核、设置/主题、离线同步、manifest/SW | ✅ 完成 |
| 4 | 文档与上线准备（部署指南、快捷指令、维护说明） | ✅ 完成 |
| v0.4 | 登录防爆破与安全头、全库 JSON 备份/幂等导入、IndexedDB 离线可读缓存 + SW Cache-First、3 秒速记算账抽屉与 iOS 手感、债务聚合/订阅查询加固 | ✅ 完成 |
| v0.5 | 多模态截图直传识账、规则/Apple Pay 短路、借还自动分流与预算预警、AI 管家 Function Calling 跨月查询 + SSE 流式对话、微信/支付宝 CSV 智能导入、快捷指令一键撤销 | ✅ 完成 |
| v0.6 | 云端资产账户与净资产、双向转账（`toAccount`）、分类月预算、极简矢量/Emoji 图标体系、流水左滑快操、统计页轻分栏、自定义分类管理、AI 管家账户与预算查询 | ✅ 完成 |
| v1.0 | HttpOnly Cookie 会话 + 零依赖 WebAuthn Passkey（FaceID/TouchID 无感解锁）、固定账单/分期 Cron 自动入账、国内免 VPN 自定义域名指南、`npm run upgrade` 一键升级与 GitHub Actions CI/CD | 🚧 进行中 |

## 目录约定

```
src/          第 2 期：Worker 入口 src/index.ts（Hono app，export default）
web/          第 3 期：Vite root；入口 web/index.html、web/src/**
shared/       types.ts / categories.ts（前后端共用，别名 @shared/*）
migrations/   D1 迁移（只增不改，新增 0002_*.sql ...）
tests/        第 2 期 vitest
dist/web/     前端构建产物（Worker assets 目录，git 忽略）
```

## 环境绑定（wrangler.jsonc 已冻结）

- `env.DB`（D1 `ai-ledger-db`）、`env.ASSETS`（静态资源）
- `placement: { mode: "smart" }`（减少 D1 跨区延迟并降低香港边缘节点命中 Gemini 地区限制的概率）
- vars：`AI_PROVIDER`(auto) `GEMINI_MODEL`(`gemini-3.5-flash-lite`) `OPENAI_MODEL`(`gpt-4o-mini`) `OPENAI_BASE_URL` `DAILY_AI_LIMIT`(50)
- secrets（`.dev.vars` / `wrangler secret put`）：`APP_ACCESS_PIN`、`API_BEARER_TOKEN`、`GEMINI_API_KEY`、`OPENAI_API_KEY`
- `run_worker_first: ["/api/*", "/robots.txt", "/health"]`，其余路径走 SPA 回落。
- 注意：`wrangler.example.jsonc` 中 `database_id` 为全 0 占位，`wrangler.jsonc` 已被 `.gitignore` 忽略；运行 `npm run setup` 或 `wrangler d1 create ai-ledger-db` 自动写入真实 ID。
- `src/env.ts` 已定义 `Env` 接口（DB: D1Database, ASSETS: Fetcher, 上述 vars/secrets）。

## 冻结的 API 契约

类型均来自 `shared/types.ts`。鉴权两种：
- **Bearer**：`Authorization: Bearer <API_BEARER_TOKEN>`（快捷指令长期令牌）
- **Session**：支持 `Authorization: Bearer <login 返回的 token>` 与 `HttpOnly; SameSite=Lax; Secure` Cookie（`ai_ledger_session`，PWA 网页端自动携带，密钥派生自 `APP_ACCESS_PIN`+`API_BEARER_TOKEN`）
- **Passkey / WebAuthn**：零依赖纯 Web Crypto（支持 ES256 / RS256），绑定后支持 iPhone FaceID / TouchID 一键签发 HttpOnly Session Cookie + Token
- “App” = 接受 Session（Header 或 Cookie）或 Bearer 任一。统一错误体 `ApiError`（HTTP 401/400/429/500）。金额均为分，时间均为带偏移 ISO 字符串。

| 方法 | 路径 | 鉴权 | 请求 | 响应 |
| :-- | :-- | :-- | :-- | :-- |
| GET | `/health` | 无 | — | `{ ok: true }` |
| GET | `/robots.txt` | 无 | — | `User-agent: *\nDisallow: /` |
| GET | `/api/auth/status` | 无（带令牌/Cookie 则 authenticated=true） | — | `AuthStatusResponse`（含 `passkeysConfigured`，未登录隐藏真实 AI Key 配置态） |
| POST | `/api/auth/login` | 无 | `LoginRequest` | `LoginResponse` + 写入 `HttpOnly` Session Cookie（按 IP 阶梯防爆破锁定，触发返 429） |
| POST | `/api/auth/logout` | 无 | — | `{ ok: true }` + 清除 `HttpOnly` Session Cookie |
| GET/DELETE | `/api/auth/passkeys[/:id]` | App | — | `{ items: PasskeyCredentialDTO[] }` / `{ ok: true }` |
| POST | `/api/auth/passkey/register/options\|verify` | App | 注册选项 / WebAuthn 凭证 | 创建选项 / `PasskeyCredentialDTO`（201） |
| POST | `/api/auth/passkey/login/options\|verify` | 无（受 IP 防爆破保护） | 登录选项 / WebAuthn 断言 | 登录选项 / `LoginResponse` + 写入 `HttpOnly` Cookie |
| POST | `/api/ingest` | Bearer(快捷指令) 或 Session | `IngestRequest`（支持纯文本或 `imageBase64`/`imageMimeType` 多模态识图） | `IngestResponse`（支持规则/Apple Pay 短路、报销池与借还自动分流、预算/大额预警） |
| GET | `/api/transactions` | App | query: `ListTransactionsQuery` | `ListTransactionsResponse` |
| POST | `/api/transactions` | App | `CreateTransactionInput` | `TransactionDTO`（201；同 id/dedupKey 幂等返回已有） |
| POST | `/api/transactions/sync` | App | `{ items: CreateTransactionInput[] }` | `{ results: IngestItemResult[] }`（离线同步，source 默认 `offline_sync`） |
| DELETE | `/api/transactions/latest` | App | query: `windowMinutes`（1~30，默认 10） | `UndoLatestResponse`（快捷指令一键撤销时间窗内最新 1 笔） |
| GET | `/api/transactions/:id` | App | — | `TransactionDTO` |
| PATCH | `/api/transactions/:id` | App | `UpdateTransactionInput` | `TransactionDTO`（改分类时自动学习 merchant_rules，needsReview 置 false） |
| DELETE | `/api/transactions/:id` | App | — | `{ ok: true }` |
| POST | `/api/import/parse` | App | `{ rows: BillImportRawRow[] }`（最多 300 条） | `BillImportParseResponse`（规则 + 批量 AI 分类 + 精确/±3 分钟模糊去重） |
| POST | `/api/import/commit` | App | `{ items: BillImportPreviewRow[] }` | `BillImportCommitResponse`（幂等批量入库，`source='csv_import'`） |
| GET | `/api/stats?month=YYYY-MM` | App | query: `excludeReimbursable=1`（可选） | `StatsResponse`（含支出/收入双维度、日均/单均/环同比、账户分布、大额提醒、报销池与借还汇总） |
| GET | `/api/stats/year?year=YYYY` | App | query: `excludeReimbursable=1`（可选） | `YearlyStatsResponse`（年度 12 个月收支聚合、账户分布、报销池与借还汇总） |
| GET | `/api/reimbursements` | App | — | `ReimburseSummaryResponse`（独立报销池总账及到账记录列表） |
| POST/PATCH/DELETE | `/api/reimbursements/payouts[/:id]` | App | `Create/UpdateReimbursePayoutInput` | `ReimbursePayoutDTO` / `{ ok: true }` |
| GET | `/api/debts` | App | — | `DebtSummaryResponse`（独立借还账本按人余额汇总及流水） |
| POST/PATCH/DELETE | `/api/debts/records[/:id]` | App | `Create/UpdateDebtRecordInput` | `DebtRecordDTO` / `{ ok: true }` |
| GET | `/api/accounts` | App | — | `AccountsSummaryResponse`（各账户实时余额、总资产/总负债/净资产） |
| POST | `/api/accounts` | App | `CreateAccountInput` | `AccountDTO`（201） |
| PATCH | `/api/accounts/:id` | App | `UpdateAccountInput` | `AccountDTO` |
| DELETE | `/api/accounts/:id` | App | — | `{ ok: true }` |
| POST | `/api/accounts/sync-from-history` | App | — | `{ created: number; items: AccountDTO[] }`（从历史流水 payment 幂等同步建户） |
| GET | `/api/budgets` | App | — | `{ items: CategoryBudgetDTO[] }`（按分类设置的月预算列表） |
| PUT | `/api/budgets/:categoryId` | App | `{ monthlyBudgetCents: number }` | `CategoryBudgetDTO` |
| DELETE | `/api/budgets/:categoryId` | App | — | `{ ok: true }` |
| GET | `/api/recurring` | App | — | `{ items: RecurringRuleDTO[] }`（固定账单与分期规则列表） |
| POST/PATCH/DELETE | `/api/recurring[/:id]` | App | `Create/UpdateRecurringRuleInput` | `RecurringRuleDTO` / `{ ok: true }` |
| POST | `/api/recurring/run-due` | App | — | `RunRecurringResponse`（手动触发检查并幂等执行到期固定账单入账） |
| GET | `/api/subscriptions` | App | — | `{ items: SubscriptionAlert[] }` |
| GET | `/api/rules` | App | — | `{ items: MerchantRuleDTO[] }` |
| DELETE | `/api/rules/:id` | App | — | `{ ok: true }` |
| GET | `/api/settings` | App | — | `AppSettings` |
| PUT | `/api/settings` | App | `UpdateSettingsInput` | `AppSettings` |
| POST | `/api/assistant/chat` | App | `AssistantChatRequest` | `AssistantChatResponse`（含 Function Calling 跨月查询结果与 `links` 跳转胶囊） |
| POST | `/api/assistant/chat/stream` | App | `AssistantChatRequest` | SSE 流（`event: tool / chunk / done / error`，严禁 SW 缓存） |
| GET | `/api/backup` | App | — | `FullBackupPayload`（全库 5 表 JSON 附件下载） |
| POST | `/api/backup/import` | App | `FullBackupPayload` | `BackupImportResponse`（严格校验 + `INSERT OR IGNORE` 幂等合并） |
| GET | `/api/export?month=YYYY-MM` 或 `?year=YYYY` | App | — | CSV（text/csv, UTF-8 BOM，含可报销/已报销列） |

约定：
- DB 列 snake_case ↔ DTO camelCase；`needs_review/is_aa/aa_settled/is_reimbursable/reimburse_settled` 0/1 ↔ boolean。
- `GET /api/transactions` 支持 `month` / `year`、`category`、`payment`、`spendingOnly=1`、`excludeReimbursable=1`、`isAA`、`reimbursable=pending|settled|all`（不传 `month` 时可跨月查询）。
- `settings.value` 为 JSON 字符串（`theme` → `"apple"`、`monthly_budget_cents` → `400000`、`custom_categories` → `[]`）。
- `dedup_key` 建议：`sha1(amountCents|merchant|occurredAt 精确到分钟)`；冲突则返回 `status:'duplicate'`。
- AI 解析失败/额度超限（`ai_usage_daily`，上限 `DAILY_AI_LIMIT`）时降级 `fallback`（正则 + merchant_rules），并 `needsReview=true`。
- 开发期 CORS 不需要（Vite 代理 `/api` → 8787）。

## 数据库（migrations/0001_init.sql ~ 0008_passkeys_recurring.sql）

| 表 | 说明 |
| :-- | :-- |
| `transactions` | 账单。`type` CHECK(expense/income/transfer/refund)；`dedup_key` UNIQUE；`0002_reimbursable.sql` 增量追加 `is_reimbursable` / `reimburse_settled` 及联合索引 `idx_transactions_reimbursable`；`0006_v04_hardening.sql` 新增复合索引 `idx_transactions_occurred_type_reimb(occurred_at, type, is_reimbursable)`；`0007_accounts_budgets.sql` 增量追加双向转账目标账户列 `to_account`；`category` 存分类 id |
| `accounts` | 云端资产账户表（`0007_accounts_budgets.sql`），`kind` 支持 `ewallet/debit/credit/cash/investment`，记录期初余额、信用卡额度/账单日/还款日、是否计入净资产与排序，结合流水实时核算各账户余额与净资产 |
| `category_budgets` | 分类月预算表（`0007_accounts_budgets.sql`），主键 `category_id`，记录单分类 `monthly_budget_cents`，供月报超支预警与 AI 管家查询 |
| `recurring_rules` | 固定账单与分期规则表（`0008_passkeys_recurring.sql`），支持 `monthly/weekly/yearly`、分期剩余期数递减与自动停用，由 Cloudflare Cron（每日 08:10 北京时间）及 `/api/recurring/run-due` 幂等入账 |
| `webauthn_credentials` | 已绑定的 Passkey/FaceID 公钥凭证表（`0008_passkeys_recurring.sql`），存储 JWK 公钥、算法（-7/-257）、`counter` 与设备备注 |
| `webauthn_challenges` | 一次性 WebAuthn 注册/登录 Challenge 表（`0008_passkeys_recurring.sql`），5 分钟过期且消费即删防重放 |
| `reimburse_payouts` | 独立报销到账表（`0003_reimburse_payouts.sql`），与可报销消费共同核算报销池余额，不计入月/年收入；`0004_reimburse_backfill.sql` 幂等回溯历史报销记录 |
| `debt_records` | 独立借还 / AA 往来账本（`0005_debt_records.sql`），`direction` CHECK(lend/repay/borrow/return)，按人 SQL 全量聚合净余额，不计入月/年收支 |
| `merchant_rules` | 商户→分类学习规则，`merchant_pattern` UNIQUE，`hit_count` 命中次数 |
| `settings` | KV；默认 theme/monthly_budget_cents/currency/ai_provider/custom_categories |
| `ai_usage_daily` | 每日 AI 调用计数，`day` 为 `YYYY-MM-DD`（Asia/Shanghai） |
| `auth_attempts` | 按 IP 记录 PIN/Passkey 登录失败次数与阶梯锁定截止时间（`0006_v04_hardening.sql`），用于防暴力破解 |

## 本地命令

```powershell
cd D:\ai-ledger
npm install
npm run db:migrate:local   # 应用迁移到 .wrangler/state（本地 D1）
npm run dev:api            # Worker http://127.0.0.1:8787
npm run dev:web            # Vite   http://localhost:5173（代理 /api）
npm run typecheck          # tsc --noEmit（src/ shared/ tests/）
npx tsc -p tsconfig.web.json --noEmit   # 前端类型检查
npm test                   # vitest run
npm run build:web          # 产物 dist/web
npm run deploy             # 构建 + 部署（第 4 期）
```
本地默认：PIN `123456`；Bearer `dev-shortcut-token-change-me-32ch`（见 `.dev.vars`）。

## 第 1 期完成记录

- `npm install` 成功（140 包，版本已在 package.json 中锁定为 ^实际安装版本）。
- `npm run db:migrate:local` 成功，4 张业务表 + `d1_migrations` 已建，settings 5 条默认值已写入。
- `tsc --noEmit`（根与 web 配置）通过。

## 第 2 期完成记录（后端 + 双 AI 引擎）

- **已交付核心模块**（src/ 共 26 个文件，零改动 `shared/` 与 `migrations/`）：
  - 入口与环境：`src/index.ts`、`src/env.ts`、`src/utils/http.ts`、`src/utils/time.ts`
  - 安全与限流：`src/middleware/auth.ts`（常量时间 Bearer + Web Crypto HMAC-SHA256 30 天 Session）、`src/middleware/rateLimit.ts`（D1 `ai_usage_daily` 每日 AI 次数硬限）
  - 可插拔 AI 引擎：`src/ai/interface.ts`、`src/ai/router.ts`、`src/ai/prompts.ts`、`src/ai/sanitize.ts`（银行卡/余额/单号脱敏 + SHA-1 去重指纹）、`src/ai/classify.ts`、`src/ai/normalize.ts`、`src/ai/providers/gemini.ts`（Google Gemini REST Structured Output）、`src/ai/providers/openai.ts`（OpenAI/兼容接口 `json_schema strict:true`）、`src/ai/providers/fallback.ts`（离线/无 Key 智能解析与本地问答兜底）
  - 数据访问与服务：`src/db/transactions.ts`、`src/db/rules.ts`、`src/db/settings.ts`、`src/services/ledger.ts`、`src/services/stats.ts`、`src/services/subscriptions.ts`
  - 全部冻结路由：`src/routes/auth.ts`、`src/routes/ingest.ts`、`src/routes/transactions.ts`、`src/routes/account.ts`、`src/routes/reports.ts`
  - 测试配置与单测：`vitest.config.ts`（独立于前端 `vite.config.ts` 的 `root: "web"`）、`tests/core.test.ts`
- **实测验收结果（全部绿灯）**：
  - `npm run typecheck`：0 报错通过
  - `npm test`：12/12 单测通过（脱敏、去重指纹、微信优惠实付、退款/转账、语音多笔拆单+AA、商户规则记忆、订阅雷达、HMAC Session 签名/过期校验）
  - 本地 npx wrangler dev --port 8787 使用隔离 D1，36 次 HTTP 请求断言全部通过。覆盖健康检查、robots、鉴权、两种令牌入账与重复提交 duplicate、交易 CRUD 和离线同步、分类纠正与规则学习、统计、订阅、设置持久化（apple → fintech → apple）、助手、UTF-8 BOM CSV 及 400/401/404。AI 使用 fallback，未调用远程模型。已清空测试交易和规则并停止本次进程。

## 第 3 期完成记录（前端 iPhone PWA）

- `web/` 共 21 个文件，提供账单录入、列表、统计、待审核和设置，支持 3 套主风格 + 4 套扩展皮肤。
- 断网录入进入离线队列，联网后同步。Service Worker（SW）不缓存 `/api/*`。
- 前端 `tsc` 检查 0 报错，`vite build` 产出于 `dist/web/`，由 Worker 托管。

## 第 4 期完成记录（文档与上线准备）

已完成 [Cloudflare 部署指南](docs/DEPLOY_CLOUDFLARE.md)、[iPhone 快捷指令指南](docs/IPHONE_SHORTCUTS.md) 和 [README.md](README.md)。远程环境尚未部署，剩余操作由用户在自己的 Cloudflare 账号下完成。

## 上线前 4 步速查

在项目根目录用 PowerShell 依次执行，首次上线详见[部署指南](docs/DEPLOY_CLOUDFLARE.md)。

1. **登录**。运行 `npx wrangler login`，在浏览器中授权。
2. **创建并初始化 D1**。运行 `npx wrangler d1 create ai-ledger-db`，将返回的 `database_id` 填入 `wrangler.jsonc` 原有绑定，替换全零占位值。运行 `npm run db:migrate:remote` 创建表。
3. **设置密钥**。依次运行 `npx wrangler secret put APP_ACCESS_PIN` 和 `npx wrangler secret put API_BEARER_TOKEN`，按提示输入生产 PIN 和随机令牌。按需用同一命令设置 `GEMINI_API_KEY` 或 `OPENAI_API_KEY`。
4. **部署并验证**。运行 `npm run deploy`，访问返回地址的 `/health`，再打开首页解锁并试记一笔。
