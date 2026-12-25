# 更新日志（Changelog）

本文件记录自首次建库发布（`v0.1.0`）以来面向下次发版的所有改动，便于统一发布线上版本与同步 GitHub。

## [Unreleased]（待发布改动，基线：`v0.2.0`）

### 新增功能与重构
- **报销池（独立总账余额模式）**（[migrations/0003_reimburse_payouts.sql](migrations/0003_reimburse_payouts.sql)、[src/db/reimbursements.ts](src/db/reimbursements.ts)、[src/routes/reimbursements.ts](src/routes/reimbursements.ts)、[src/services/stats.ts](src/services/stats.ts)、[web/src/components/ReimbursePayoutSheet.tsx](web/src/components/ReimbursePayoutSheet.tsx)、[web/src/pages/LedgerPage.tsx](web/src/pages/LedgerPage.tsx)、[web/src/pages/StatsPage.tsx](web/src/pages/StatsPage.tsx)）：
  - 新增 `reimburse_payouts` 独立报销到账表与 `/api/reimbursements` 全套 CRUD 接口，报销回款独立核算、不计入月/年收入也不冲减月/年消费；
  - 彻底解决「公司统一打款只覆盖部分消费、无法对应具体账单，且报销金额可能高于已记消费」的痛点：平时消费仅需勾选「可报销（计入报销池）」，公司统一打款时直接登记实收金额（不限上限），系统自动连续核算「尚待报销 / 已结平 / 多报盈余」三种状态；
  - 明细页「报销」视图升级为报销池总账卡片 +「垫付消费 / 到账记录」双栏切换（支持编辑与删除到账记录）；月报/年报与 AI 财务管家同步展示报销池状态；
  - 新增幂等数据迁移 [migrations/0004_reimburse_backfill.sql](migrations/0004_reimburse_backfill.sql) 与自动防呆：自动回溯归集历史备注/商户含「报销」的支出与旧版「报销收款」记录；后续手动填写备注含「可报销」自动点亮开关，手动或快捷指令录入「报销到账」自动分流至独立报销池（不混入月/年收入）。
- **个人自付统计视角、银行卡账单、借还往来账本、快捷高频模板与月末预测**（[migrations/0005_debt_records.sql](migrations/0005_debt_records.sql)、[src/db/debts.ts](src/db/debts.ts)、[src/routes/debts.ts](src/routes/debts.ts)、[src/db/transactions.ts](src/db/transactions.ts)、[src/services/stats.ts](src/services/stats.ts)、[web/src/utils/quickTemplates.ts](web/src/utils/quickTemplates.ts)、[web/src/components/DebtRecordSheet.tsx](web/src/components/DebtRecordSheet.tsx)、[web/src/components/EditSheet.tsx](web/src/components/EditSheet.tsx)、[web/src/pages/LedgerPage.tsx](web/src/pages/LedgerPage.tsx)、[web/src/pages/StatsPage.tsx](web/src/pages/StatsPage.tsx)）：
  - **剔除可报销 / 仅看个人自付**：明细页与统计页（月报 & 年报）新增联动开关，开启后预算进度、日均/单均、环同比、分类、银行卡分布、商户与月末预测均剔除可报销垫付支出；
  - **记住常用支付方式 + 快捷高频模板**：自动记住上次及各分类常用银行卡/支付方式，并根据近期真实消费自动生成「常用一键填」快捷胶囊，点一下再输金额即可入账；
  - **按银行卡 / 支付方式统计与穿透**：月报与年报新增支付方式分布卡片，月报点击任意支付方式可直接跳转明细页筛选对应流水；
  - **借还 / AA 往来独立追踪**：新增 `debt_records` 表与 `/api/debts` 接口，支持「借出 / 收到还款 / 借入 / 归还借款」按人核算净余额与分次还清，明细页新增「借还」视图（含一键「记还款 / 记归还」与待结算 AA 汇总），不扭曲日常消费收入报表；
  - **月末消费预测 + 大额异常提示**：月报新增按当前日均节奏估算的月末总支出与预算结余/超支预警，并自动列出本月单笔大额异常消费；
  - **消费项目支出明细下钻**（[web/src/components/CategoryDetailSheet.tsx](web/src/components/CategoryDetailSheet.tsx)）：月报与年报点击任意消费分类可直接弹出该分类全部支出/退款明细，支持实时切换「剔除可报销」、按时间/金额排序、按子细项二次筛选以及点击单笔直接编辑；明细页在「仅看自付」模式下同步过滤可报销流水；
  - **财务报表「支出 / 收入」双视角切换**（[src/db/transactions.ts](src/db/transactions.ts)、[src/services/stats.ts](src/services/stats.ts)、[web/src/pages/StatsPage.tsx](web/src/pages/StatsPage.tsx)）：月报与年报均支持一键切换至「收入」视角，查看总收入、入账笔数、笔均、环比/同比、收入趋势图、收入来源构成（支持点击下钻查看收入明细）及入账账户分布；Service Worker 升级至 `v10`。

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
