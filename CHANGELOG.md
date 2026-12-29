# 更新日志（Changelog）

本文件记录自首次建库发布（`v0.1.0`）以来面向下次发版的所有改动，便于统一发布线上版本与同步 GitHub。

## [v1.0.0] - 2026-12-29

### 新增功能与升级（v1.0 第四阶段 · 无感解锁、自动周期入账与开源自动化）
- **iPhone FaceID / Passkey 无感解锁 + `HttpOnly` Cookie 会话**（[migrations/0008_passkeys_recurring.sql](migrations/0008_passkeys_recurring.sql)、[src/middleware/webauthn.ts](src/middleware/webauthn.ts)、[src/middleware/auth.ts](src/middleware/auth.ts)、[src/routes/auth.ts](src/routes/auth.ts)、[web/src/components/AuthGate.tsx](web/src/components/AuthGate.tsx)、[web/src/pages/SettingsPage.tsx](web/src/pages/SettingsPage.tsx)）：
  - 基于 Cloudflare Workers 原生 Web Crypto 实现零第三方依赖 WebAuthn（支持 ES256 / RS256、SPKI 与 CBOR 公钥解析、一次性 Challenge 防重放与 IP 阶梯防爆破），在设置页可绑定/管理多台设备的面容 ID / 触控 ID，解锁页一键生物识别登录并保留 6 位 PIN 回退；
  - 浏览器会话升级为 `HttpOnly; SameSite=Lax`（HTTPS 自动 `Secure`）Cookie，退出同步调用 `POST /api/auth/logout` 清除，快捷指令继续兼容长期 Bearer 令牌。
- **固定账单 / 房租 / 订阅 / 分期 Cron 自动入账**（[src/db/recurring.ts](src/db/recurring.ts)、[src/services/recurring.ts](src/services/recurring.ts)、[src/routes/recurring.ts](src/routes/recurring.ts)、[src/index.ts](src/index.ts)、[web/src/components/RecurringSheet.tsx](web/src/components/RecurringSheet.tsx)）：
  - 新增 `recurring_rules` 表与 `/api/recurring` 全套 CRUD 及手动执行接口，配置 Workers Cron（每日北京时间 08:10）按确定性 `dedup_key` 幂等自动入账，支持平/闰年月底回落与分期自动递减完结；
  - 设置页与统计页提供管理抽屉与一键执行到期入账；全库 JSON 备份与 AI 管家（`query_special_ledgers`）同步覆盖固定账单与分期计划。
- **国内免 VPN 自定义域名向导、一键升级与 GitHub Actions**（[docs/CUSTOM_DOMAIN.md](docs/CUSTOM_DOMAIN.md)、[scripts/upgrade.mjs](scripts/upgrade.mjs)、[scripts/setup.mjs](scripts/setup.mjs)、[.github/workflows/ci.yml](.github/workflows/ci.yml)、[.github/workflows/deploy.yml](.github/workflows/deploy.yml)）：
  - 新增国内免 VPN 绑定自有域名保姆级指南与 `npm run upgrade` 一键安全升级脚本（不触碰已有密钥）；新增 PR/Push 自动测试 CI 与供 Fork 朋友使用的 GitHub Actions 一键部署工作流；Service Worker 升级至 `v16`，单测扩充至 48/48。

### 新增功能与升级（v0.6 第三阶段 · 视觉高级感与专业资产管理）
- **云端复式账户体系与实时净资产**（[migrations/0007_accounts_budgets.sql](migrations/0007_accounts_budgets.sql)、[src/db/accounts.ts](src/db/accounts.ts)、[src/routes/accounts.ts](src/routes/accounts.ts)、[web/src/components/AccountsSheet.tsx](web/src/components/AccountsSheet.tsx)、[web/src/components/QuickAddModal.tsx](web/src/components/QuickAddModal.tsx)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)）：
  - 新增 `accounts` 表与 `transactions.to_account` 双向转账列，支持电子钱包/储蓄卡/信用卡（含额度、账单日、还款日）/现金/理财 5 类账户，纯 SQL 全量实时聚合账户余额、总资产、总负债与净资产，并支持一键从历史流水同步银行卡账户；
  - 记账与编辑转账时支持选择「转出账户 → 转入账户」，全库 JSON 备份同步兼容导出与幂等导入账户与分类预算；AI 管家新增 `query_accounts_and_budgets` 工具可直接查账户余额、净资产与分类预算。
- **分类子预算与自定义分类闭环**（[src/db/budgets.ts](src/db/budgets.ts)、[src/routes/budgets.ts](src/routes/budgets.ts)、[shared/categories.ts](shared/categories.ts)、[src/db/settings.ts](src/db/settings.ts)、[web/src/pages/SettingsPage.tsx](web/src/pages/SettingsPage.tsx)）：
  - 新增 `category_budgets` 表与 `/api/budgets` 接口，设置页支持按支出大类设置/清除月预算上限，统计页实时展示分类子预算进度条与超支预警（联动「含可报销 / 个人自付」口径）；
  - 设置页补齐自定义分类完整增删改 UI，全面支持支出/收入/转账三种类型与子细项标签。
- **统一矢量图标体系、流水左滑快操与统计页减负**（[web/src/components/CategoryIcon.tsx](web/src/components/CategoryIcon.tsx)、[web/src/utils/iconStyle.ts](web/src/utils/iconStyle.ts)、[web/src/components/SwipeTxRow.tsx](web/src/components/SwipeTxRow.tsx)、[web/src/pages/LedgerPage.tsx](web/src/pages/LedgerPage.tsx)、[web/src/pages/StatsPage.tsx](web/src/pages/StatsPage.tsx)）：
  - 新增极简矢量图标徽章（默认开启，可在设置页一键切回经典 Emoji），覆盖全部分类与高频细项；
  - 明细页流水支持 iOS 左滑快操（标记/取消可报销、一键退款、二次确认删除）；统计页顶部引入「概览 / 趋势 / 构成」3 分栏轻视图大幅减少滚动负担；Service Worker 升级至 `v15`，单测扩充至 38/38。

### 新增功能与升级（v0.5 第二阶段 · AI 跨越式升级）
- **多模态截图直传识账 + 规则短路 + 借还分流 + 预算回执**（[src/ai/router.ts](src/ai/router.ts)、[src/ai/providers/gemini.ts](src/ai/providers/gemini.ts)、[src/ai/providers/openai.ts](src/ai/providers/openai.ts)、[src/routes/ingest.ts](src/routes/ingest.ts)、[web/src/components/QuickAddModal.tsx](web/src/components/QuickAddModal.tsx)）：
  - `POST /api/ingest` 支持直接上传压缩截图（`imageBase64`/`imageMimeType`），接入 Gemini `inline_data` 与 OpenAI `image_url` 视觉识账，PWA 快捷录入新增「选截图/拍照识账」并自动在浏览器压缩至 1280px JPEG；
  - 纯文本规范 Apple Pay 单笔、高置信私有商户规则命中及明确借还指令实现本地短路直出，不消耗每日 50 次 AI 额度；
  - 自动识别个人借还指令并分流至 `debt_records`；新支出入账后在回执 `summary` 自动追加「本月剩余/已超预算」与大额提醒。
- **AI 管家 Function Calling 跨月真查账 + SSE 流式全屏对话**（[src/ai/assistantTools.ts](src/ai/assistantTools.ts)、[src/routes/reports.ts](src/routes/reports.ts)、[web/src/pages/AssistantPage.tsx](web/src/pages/AssistantPage.tsx)、[web/src/pages/LedgerPage.tsx](web/src/pages/LedgerPage.tsx)、[web/src/App.tsx](web/src/App.tsx)）：
  - 新增 3 个严格只读 D1 查询工具（`query_transactions` 跨月/跨年/按商户汇总、`compare_periods` 周期对比、`query_special_ledgers` 报销池与借还查询），Gemini/OpenAI 最多 3 轮 Tool Calling（仅扣 1 次额度），无 Key 离线兜底同样支持跨月查账；
  - 新增 `POST /api/assistant/chat/stream` SSE 流式接口；AI 管家页升级为全视口流式对话（切月不丢记录），实时显示查账进度并在回复下方渲染跳转胶囊，点击直达对应月份/分类/搜索明细。
- **微信 / 支付宝账单 CSV 智能导入**（[src/services/billImport.ts](src/services/billImport.ts)、[src/routes/import.ts](src/routes/import.ts)、[web/src/utils/billCsvParser.ts](web/src/utils/billCsvParser.ts)、[web/src/components/BillImportSheet.tsx](web/src/components/BillImportSheet.tsx)、[web/src/pages/SettingsPage.tsx](web/src/pages/SettingsPage.tsx)）：
  - 浏览器本地自动识别 UTF-8 / GB18030(GBK) 与微信/支付宝表头，剥离单号卡尾号后提交解析；后端按「私有规则 → 本地规则 → 25 商户批量 AI 分类」分层归类，结合精确 `dedup_key` 与 ±3 分钟同额模糊去重，确认后幂等批量入库。
- **快捷指令 2.0 能力与文档**（[src/routes/transactions.ts](src/routes/transactions.ts)、[docs/IPHONE_SHORTCUTS.md](docs/IPHONE_SHORTCUTS.md)、[web/public/sw.js](web/public/sw.js)）：
  - 新增 `DELETE /api/transactions/latest`（10 分钟安全窗内一键撤销刚记的那一笔）；补充多模态直传、语音撤销与弱网 iCloud 暂存补发教程；Service Worker 升级至 `v14`，单测扩充至 30/30。

### 新增功能与升级（v0.4 第一阶段）
- **「3 秒速记」极速抽屉与 iOS 原生手感**（[web/src/components/QuickAddModal.tsx](web/src/components/QuickAddModal.tsx)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)、[web/src/components/TrendLineChart.tsx](web/src/components/TrendLineChart.tsx)、[web/src/pages/LedgerPage.tsx](web/src/pages/LedgerPage.tsx)、[web/src/index.css](web/src/index.css)）：
  - 手动记账升级为紧凑单屏布局 + 自研 iOS 算账数字键盘（支持 `12+8.5` 连续加减实时计算，聚焦文字框自动切系统键盘），记住上次入口偏好；
  - 底部抽屉新增弹簧进退场过渡与顶部把手跟手下拉关闭；开关统一升级为 iOS 胶囊 Toggle；折线/柱状图支持移动端手指滑动跟指查数（Touch Scrubbing）；明细页加载态升级为 shimmer 骨架屏。
- **Local-First 真离线可读与秒开 PWA**（[web/public/sw.js](web/public/sw.js)、[web/src/offline/idbCache.ts](web/src/offline/idbCache.ts)、[web/src/api/client.ts](web/src/api/client.ts)、[web/index.html](web/index.html)、[web/public/manifest.webmanifest](web/public/manifest.webmanifest)）：
  - Service Worker 升级至 `v13`，导航 `/` 改为 Cache-First + 后台静默更新，消除国内弱网 3.5 秒超时白屏；
  - 新增零依赖 IndexedDB 本地只读缓存，断网也可浏览历史账单、统计报表、报销池与借还汇总，退出或 401 自动清空私有缓存；新增 `icon-180.png` / `icon-512.png` 兼容 iOS 主屏图标。
- **安全加固与全库 JSON 备份恢复**（[migrations/0006_v04_hardening.sql](migrations/0006_v04_hardening.sql)、[src/middleware/authRateLimit.ts](src/middleware/authRateLimit.ts)、[src/routes/auth.ts](src/routes/auth.ts)、[src/index.ts](src/index.ts)、[src/db/backup.ts](src/db/backup.ts)、[src/routes/backup.ts](src/routes/backup.ts)、[web/src/pages/SettingsPage.tsx](web/src/pages/SettingsPage.tsx)）：
  - 新增 D1 阶梯式登录防爆破锁定（`auth_attempts` 表）、CSP/HSTS/X-Frame-Options 等全套安全响应头，并收紧未登录 `/api/auth/status` 响应；
  - 新增 `/api/backup` 全库 JSON 导出与 `/api/backup/import` 幂等合并导入（覆盖交易、报销到账、借还、商户规则与设置），设置页提供一键备份与恢复；`scripts/setup.mjs` 改为幂等保留已有 PIN/Token 避免冲断快捷指令。

### 修复与优化
- **固定账单移动端交互重构、iOS 抽屉防溢出与 PWA 自动更新**（[web/src/components/RecurringSheet.tsx](web/src/components/RecurringSheet.tsx)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)、[web/src/index.css](web/src/index.css)、[web/src/main.tsx](web/src/main.tsx)、[web/public/sw.js](web/public/sw.js)）：
  - 重构固定账单新增/编辑表单为单手紧凑抽屉（内置房租/订阅/分期/工资快捷模板、大号金额卡、零键盘周期与扣款日点选、4 列分类网格、可折叠「更多设置」与底部吸底操作栏）；
  - 全局锁死 iOS Safari 原生 `<dialog>`、`fieldset` 与日期输入宽度，根治移动端底部弹窗左右裁切溢出；
  - `main.tsx` 新增 Service Worker `controllerchange` 自动刷新与前台切回定时检查更新，`sw.js` 升级至 `v18`。
- **三大后端隐患修复与单测加固**（[shared/categories.ts](shared/categories.ts)、[src/db/debts.ts](src/db/debts.ts)、[src/db/transactions.ts](src/db/transactions.ts)、[src/services/stats.ts](src/services/stats.ts)、[tests/v04.test.ts](tests/v04.test.ts)）：
  - 修复 `resolveCategory` 未知分类兜底错位至转账项的问题；
  - `getDebtSummary` 改为 SQL `GROUP BY` 全表聚合人均净余额，彻底消除超过 300 笔截断算偏；
  - 月报订阅检测改为 SQL 预过滤（近 800 天仅扫 `>=2` 次高频商户）并新增复合索引 `idx_transactions_occurred_type_reimb`，修正 `reimbursePendingCount` 口径；单测扩充至 25/25。
- **交通出行新增「大巴客车」与「电瓶车充电」细项**（[shared/categories.ts](shared/categories.ts)、[src/ai/classify.ts](src/ai/classify.ts)、[web/src/utils/icons.ts](web/src/utils/icons.ts)）：支持手动记账一键点选「大巴客车」「电瓶车充电」，AI 规则与图标匹配同步支持大巴、客车、客运、汽车票、机场大巴以及电瓶车/电动车充电、驴充充、云易充、铁塔换电等关键词（配 `🚌` / `🔋` 图标）。

---

## [v0.3.0] - 2026-12-25

### 新增功能与重构
- **报销池（独立总账余额模式）**（[migrations/0003_reimburse_payouts.sql](migrations/0003_reimburse_payouts.sql)、[migrations/0004_reimburse_backfill.sql](migrations/0004_reimburse_backfill.sql)、[src/db/reimbursements.ts](src/db/reimbursements.ts)、[src/routes/reimbursements.ts](src/routes/reimbursements.ts)、[web/src/components/ReimbursePayoutSheet.tsx](web/src/components/ReimbursePayoutSheet.tsx)）：
  - 新增 `reimburse_payouts` 独立报销到账表与 `/api/reimbursements` 全套 CRUD 接口，报销回款独立核算、不计入月/年收入也不冲减月/年消费；
  - 平时消费只需勾选「可报销（计入报销池）」，公司统一打款时直接登记实收金额（不限上限），系统自动连续核算「尚待报销 / 已结平 / 多报盈余」三种状态；
  - 新增幂等历史回溯迁移与自动防呆：自动归集历史备注/商户含「报销」的支出与旧版报销收款记录；后续手动填写备注含「可报销」自动点亮开关，手动或快捷指令录入「报销到账」自动分流至独立报销池。
- **「借还 / AA 往来」独立账本**（[migrations/0005_debt_records.sql](migrations/0005_debt_records.sql)、[src/db/debts.ts](src/db/debts.ts)、[src/routes/debts.ts](src/routes/debts.ts)、[web/src/components/DebtRecordSheet.tsx](web/src/components/DebtRecordSheet.tsx)）：
  - 新增独立 `debt_records` 表与 `/api/debts` 接口，支持「借出 / 收到还款 / 借入 / 归还借款」按人核算净余额与分次还清，不扭曲日常消费与收入报表；
  - 明细页新增「借还」筛选视图（按人汇总 + 往来流水 + 一键「记还款 / 记归还」+ AA 分摊待收汇总），统计页与 AI 管家同步可见。
- **财务报表全面升级**（[src/db/transactions.ts](src/db/transactions.ts)、[src/services/stats.ts](src/services/stats.ts)、[web/src/pages/StatsPage.tsx](web/src/pages/StatsPage.tsx)、[web/src/components/CategoryDetailSheet.tsx](web/src/components/CategoryDetailSheet.tsx)）：
  - **「支出统计 / 收入统计」双视角切换**：月报与年报均支持一键切到收入视角，查看总收入、入账笔数、笔均、环比/同比、收入趋势图、收入来源构成及入账账户分布；
  - **「含可报销 / 个人自付」联动开关**：明细页与统计页（月报 & 年报）一键剔除可报销垫付，预算进度、日均/单均、环同比、趋势图、分类、银行卡分布、月末预测与流水列表同步过滤；
  - **消费 / 收入项目明细下钻**：月报与年报点击任意分类即可弹出完整流水抽屉，支持实时切换「剔除可报销」、按时间/金额排序、按子细项二次筛选及点击直接编辑；
  - **按银行卡 / 支付方式统计与穿透**：月报与年报新增账户分布卡片，月报点击账户直接跳回明细页筛选对应流水；
  - **月末消费预测 + 大额异常提示**：月报按当前日均节奏估算月末总支出与预算结余/超支预警，并高亮本月单笔大额消费。
- **高频记账效率优化**（[web/src/utils/quickTemplates.ts](web/src/utils/quickTemplates.ts)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)）：
  - 自动记住上次及各分类常用银行卡/支付方式，并根据近期真实消费自动生成「常用一键填」快捷胶囊，点一下再输金额即可入账；Service Worker 升级至 `v10`。

---

## [v0.2.0] - 2026-12-23

### 新增功能
- **快捷可报销追踪与一键核销**（[migrations/0002_reimbursable.sql](migrations/0002_reimbursable.sql)、[src/db/transactions.ts](src/db/transactions.ts)、[src/routes/transactions.ts](src/routes/transactions.ts)、[src/ai/prompts.ts](src/ai/prompts.ts)、[src/ai/providers/fallback.ts](src/ai/providers/fallback.ts)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)、[web/src/pages/LedgerPage.tsx](web/src/pages/LedgerPage.tsx)）：
  - 数据库增量新增 `is_reimbursable` / `reimburse_settled` 字段及索引；支持手动记账/编辑一键勾选「可报销 / 已报销」，AI 与语音/OCR 规则自动识别「可报销/出差/公司垫付」并区分「报销到账」收入；
  - 明细页新增跨月「待报销」筛选与汇总卡，支持一键点击「已报销」核销；CSV 导出同步追加「可报销 / 已报销」两列。
- **新建与编辑流水支持选择/修改日期时间**（[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)、[web/src/components/QuickAddModal.tsx](web/src/components/QuickAddModal.tsx)、[web/src/utils/format.ts](web/src/utils/format.ts)）：支持原生日历时间选择及「今天 / 昨天 / 前天 / 此刻」一键快捷补记，按本机时区精确保存无偏移。
- **原消费一键发起退款 & 手动记账保存后自动关闭**（[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)、[web/src/components/QuickAddModal.tsx](web/src/components/QuickAddModal.tsx)、[web/src/App.tsx](web/src/App.tsx)）：在任意已有支出流水的编辑弹窗中新增「记录这笔的退款（全额 / 部分）」，自动带入原金额、分类、子分类、商户与支付方式；手动记账保存后直接关闭弹窗并弹出轻提示。

### 修复与体验优化
- **无 VPN 真离线记账模式**（[web/public/sw.js](web/public/sw.js)、[web/index.html](web/index.html)、[web/src/main.tsx](web/src/main.tsx)、[web/src/api/client.ts](web/src/api/client.ts)、[web/src/App.tsx](web/src/App.tsx)、[web/src/components/QuickAddModal.tsx](web/src/components/QuickAddModal.tsx)）：
  - Service Worker 升级至 `v5`（启用 `updateViaCache: 'none'`）：修复 Cloudflare Assets `/index.html` 307 重定向导致的预缓存失效问题，直接缓存 `/` 并自动预缓存 `/assets/*` 静态资源；导航请求采用 3.5 秒限时探测，超时自动秒开本地缓存壳；移除国内易阻断的 Google Fonts 外链；
  - 为接口补充超时控制与本地设置缓存，修复启动时设置加载死循环，已解锁设备无法访问云端时自动进入离线模式，可直接点 `+` 手动记账并展示本地待同步流水，恢复连网/代理后自动重连并同步。
- **iPhone 原生手机视口锁定与防缩放**（[web/index.html](web/index.html)、[web/src/index.css](web/src/index.css)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)）：锁定 440px 手机列宽与底部抽屉宽度，禁用页面双击/双指缩放与横向回弹，强制 iOS 输入框字号 ≥ 16px 消除点击输入框自动放大，并修复 iOS 日期时间输入框右边界溢出问题。
- **Cloudflare Smart Placement**（[wrangler.jsonc](wrangler.jsonc)、[wrangler.example.jsonc](wrangler.example.jsonc)）：启用 `"placement": { "mode": "smart" }`，降低 D1 跨区延迟并减少香港边缘节点触发 Gemini 地区限制的概率。

### 文档与开源规范
- 新增根目录 MIT [LICENSE](LICENSE)，更新 [README.md](README.md)（v0.2.0 特性、v0.1.x 升级迁移步骤与 FAQ）及 [PROJECT_STATE.md](PROJECT_STATE.md) 架构契约说明。

---

## [v0.1.1] - 2026-12-18

### 修复与体验优化
- **AI 财务管家支持 Markdown 渲染**（[web/src/pages/AssistantPage.tsx](web/src/pages/AssistantPage.tsx)）：修复 AI 回复中 `**加粗**`、`*斜体*`、行内代码、有序/无序列表被直接显示成纯文本星号的问题（纯 React 安全渲染，无 XSS 风险）。

### 文档与协作
- **新增开源协作与魔改规范**（[CONTRIBUTING.md](CONTRIBUTING.md)、[README.md](README.md)）：明确 Fork + PR 双向同步流程、防隐私泄露红线、数据库增量迁移规范与提交前检查命令。

---

## [v0.1.0] - 2026-12-18（首次建库发布基线：`89ec8a6`）
- 首次整理并发布至公开 GitHub 仓库（`https://github.com/Babykibalu/ai-ledger`）；
- 包含 Cloudflare Workers + D1 全栈记账后端、3 套视觉风格 PWA 前端、年报表与折线图、跨平台一键部署脚本及已签名 iOS 快捷指令模板。
