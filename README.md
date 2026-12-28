# AI Ledger · iPhone 快捷指令 + AI 私人记账

用 iPhone 轻点手机背面截屏，结合 AI 约 3 秒完成自动记账。数据完全存在你自己的 Cloudflare 账号下（免费额度足够个人长期免费使用）。

## ✨ 核心特性

- **iPhone 原生 PWA 体验与 3 秒速记**：添加到主屏幕即像原生 App（内置 180/512px PNG 图标），锁定 440px 手机视口防缩放；自研带 `+`/`−` 实时算账数字键盘、iOS 胶囊开关、下拉关闭抽屉、图表跟指查数与骨架屏；支持 **Apple 极简风 / 暗黑金融风 / 奶油手账风** 3 套视觉风格 + 扩展皮肤。
- **多模态截图识账 + 快捷指令 2.0**：网页端与 iPhone 快捷指令均支持**直接上传支付截图/小票识账**（抗双列明细与划线原价）；内置已签名 [截屏记账-已签名模板.shortcut](shortcuts/截屏记账-已签名模板.shortcut)；支持高置信私有规则/Apple Pay 本地短路省 AI 额度、回执附带预算进度与大额预警、明确借还自动分流、以及 `DELETE /api/transactions/latest` 语音一键撤销。
- **高频记账效率优化**：支持新建/编辑自定义日期与时间（含「今天 / 昨天 / 前天 / 此刻」一键补记）、自动记忆常用银行卡与「常用一键填」快捷模板、在原消费上**两步发起全额/部分退款**、手动保存自动关闭弹窗。
- **独立报销池 & 借还往来账本**：
  - **报销池总账模式**：平时消费一键勾选「可报销」，公司统一打款时直接登记实收金额（支持部分报销与多报盈余），独立核算不污染月/年收支；
  - **借还 / AA 独立账本**：按人独立记录「借出 / 收回还款 / 借入 / 归还借款」（支持语音/文本自动识别分流），支持分次还款与一键记还款，不冲乱日常消费分类。
- **无 VPN 真离线优先 PWA**：Service Worker（`sw.js v14`）采用 Cache-First + 后台静默更新消除国内无代理等待白屏；配合 **IndexedDB 本地只读缓存**，断网时也能秒开查看历史流水、统计、报销池与借还账本，手动记账暂存本地待同步队列，联网后自动重连并幂等同步。
- **微信 / 支付宝 CSV 智能导入 & 全库备份**：浏览器本地自动识别 UTF-8 / GBK（GB18030）编码并脱敏卡号/单号，后端批量 AI 分类 + 规则命中 + ±3 分钟同额模糊去重，预览勾选一键入库；设置页同时支持**全库 5 表 JSON 备份与幂等合并恢复**。
- **AI 财务管家 2.0 & 多维报表**：AI 管家支持 **Function Calling 跨月/跨年真查账**、**SSE 流式打字机回复**及可点击跳转明细页的筛选胶囊；报表支持月/年双视图、**「支出 / 收入」**切换、**「个人自付（剔除可报销）」**全局开关、分类下钻、账户统计与 CSV 导出。
- **安全加固 & 双 AI 引擎**：6 位 PIN 登录支持按 IP 阶梯防爆破锁定（429 限流）与完整安全响应头（CSP/HSTS/X-Frame-Options）；支持 Google Gemini（默认 `gemini-3.5-flash-lite`）与 OpenAI 兼容视觉/文本接口，默认启用 Cloudflare Smart Placement；无 Key 也能用本地规则记账与查账。

---

## 🚀 3 分钟一键部署（给朋友的懒人指南）

### 部署前准备（只需 2 样）
1. 电脑安装 [Node.js（LTS 版本）](https://nodejs.org/)；
2. 注册一个免费的 [Cloudflare 账号](https://dash.cloudflare.com/)（验证邮箱即可，免费套餐无需绑卡）。

### 开始一键部署
下载本仓库（`git clone` 或点击 GitHub 页面的 **Code → Download ZIP** 解压），然后任选一种方式启动向导：

- **Windows 用户**：直接双击根目录的 **`一键部署.bat`**
- **macOS 用户**：直接双击根目录的 **`一键部署.command`**（若提示权限，终端执行 `chmod +x 一键部署.command` 后再双击）
- **命令行用户**：
  ```bash
  npm install
  npm run setup
  ```

向导会自动完成以下全部工作，无需手动改配置文件：
1. 打开浏览器登录授权你的 Cloudflare 账号；
2. 自动创建你自己的云端 D1 数据库 `ai-ledger-db` 并初始化表结构；
3. 自动构建前端并部署到你自己的 `https://ai-ledger.<你的子域>.workers.dev`；
4. 引导你设置 **6 位网页解锁 PIN**、自动生成 **32 位快捷指令 Token**、可选填入 **Gemini API Key**，全部加密写入 Cloudflare Secrets；
5. 最后在屏幕上打印你的专属网址、PIN 和快捷指令参数。

> 💡 **国内访问小提示**：免费域名 `*.workers.dev` 在国内通常需要代理访问；如果希望 iPhone 快捷指令完全直连，可在 Cloudflare Worker 的「设置 → 域和路由」里绑定自己的自定义域名。

---

## 📱 配置 iPhone 自动记账（30 秒）

1. **安装主屏幕 App**：用 iPhone Safari 打开向导给出的「网页访问地址」→ 输入 6 位 PIN → 点底部「分享 → 添加到主屏幕」。
2. **一键导入快捷指令**：把仓库里的 [shortcuts/截屏记账-已签名模板.shortcut](shortcuts/截屏记账-已签名模板.shortcut) 通过微信文件传输助手/隔空投送发到 iPhone → 用「快捷指令」打开 → 按弹窗依次粘贴向导输出的：
   - **记账接口网址**：`https://你的域名/api/ingest`
   - **授权标头**：`Bearer 你的32位Token`
3. **绑定轻点手机背面**：iPhone「设置 → 辅助功能 → 触控 → 轻点背面 → 轻点三下」→ 勾选刚导入的快捷指令。以后在微信/支付宝支付成功页轻点手机背面三下即可自动记账！

---

## 🔄 后续同步最新版本（升级到 v0.5 必看）

因为每个人的个人配置 `wrangler.jsonc` 都在 `.gitignore` 中被忽略，拉取更新不会覆盖你的数据库和密钥（`npm run setup` 也已幂等化，重跑默认保留已有 PIN 与快捷指令 Token）：

```bash
git pull
npm install
npm run db:migrate:remote   # 包含 0003~0006 迁移（报销池、借还账本、登录防爆破与高频查询索引），老用户升级必跑
npm run deploy
```

> ⚠️ **iPhone 升级后刷新缓存**：部署完成后，先**联网（或开启代理）**打开主屏幕上的「AI 记账」，等待 2 秒后上划彻底关闭 App 再重新打开一次，手机即会更新到新版离线缓存（`sw.js v14`）。历史账单不会丢失。
> 如果你是 v0.1.x 老用户，也建议对照 `wrangler.example.jsonc` 在自己的本地 `wrangler.jsonc` 中加上 `"placement": { "mode": "smart" }`。

---

## ❓ 常见问题（FAQ）

- **不开 VPN 怎么离线记账？**
  只要在这台 iPhone 上联网解锁过一次 PIN 并加载过新版缓存，之后即使关闭 VPN 或处于飞行模式，打开主屏幕 App 几秒内就会自动进入离线模式：点底部 `+` 即可手动记账并暂存在首页「本地待同步」列表中；恢复联网或打开代理后切回 App（或点顶部「重新连线」）即会自动同步上云。
- **AI 财务管家提示「本地离线分析」或触发地区限制怎么办？**
  Google Gemini 对香港等部分地区有限制。仓库已在 `wrangler.example.jsonc` 启用 Cloudflare Smart Placement（优先在靠近数据库的美西节点执行 Worker）；如果手机代理仍命中受限区域，切换至日本/新加坡/台湾/美国等非香港节点，或在「设置 → AI 引擎偏好」选择 OpenAI 兼容接口即可。
- **如何快速登记退款、报销或借还往来？**
  - **退款**：直接在「明细」里点开**原来的那笔支出** → 点底部「记录这笔的退款（全额 / 部分）」，系统会自动带入金额、分类、子分类、商户与支付方式，确认即可自动冲销对应分类支出。
  - **可报销（报销池）**：记支出时勾选「可报销」（或在备注中写「可报销」自动点亮）；公司统一打款时，在明细页点「报销 → 登记到账」录入实收金额，系统自动核算尚待报销 / 已结平 / 多报盈余，且在报表和明细页可一键切「个人自付」剔除垫付消费。
  - **借还 / AA 往来**：在明细页切到「借还」页签，点击「+ 记借还」记录借出、收回还款、借入或归还借款，按人自动算清净余额，不影响你的消费与收入统计。

---

## 🛠️ 本地开发与常用命令

首次本地体验：
```bash
cp wrangler.example.jsonc wrangler.jsonc
cp .dev.vars.example .dev.vars
npm install
npm run db:migrate:local
npm run build:web
npm run dev:api
```
浏览器打开 <http://127.0.0.1:8787>，本地默认 PIN 为 `123456`。

| 用途 | 命令 |
| :--- | :--- |
| 一键部署向导 | `npm run setup` |
| 启动本地 API（含已构建前端） | `npm run dev:api` |
| 前端热更新开发 | `npm run dev:web` |
| 类型检查 | `npm run typecheck` / `npx tsc -p tsconfig.web.json --noEmit` |
| 单元测试 | `npm test` |
| 构建前端并部署到 Cloudflare | `npm run deploy` |

## 📚 更多文档

- [更新日志（CHANGELOG）](CHANGELOG.md)
- [协作与魔改规范](CONTRIBUTING.md)
- [Cloudflare 手动部署、备份与自定义域名](docs/DEPLOY_CLOUDFLARE.md)
- [iPhone 快捷指令完整玩法（含 Apple Pay 与语音记账）](docs/IPHONE_SHORTCUTS.md)
- [架构与 API 说明](PROJECT_STATE.md)
- [开源协议（MIT License）](LICENSE)
