# Cloudflare 免费一键部署与安全加固手册

首次需要建库、授权和配置密钥。完成后，日常发布只要一条命令。下面使用 **Windows PowerShell 5.1**。每次执行一行，等提示符重新出现再继续。遇到红色错误先停下，不要跳过失败的步骤。

## 准备电脑和免费账号

1. 从 [Node.js 官网](https://nodejs.org/) 安装 Windows 版 Node.js 24 LTS，保留默认选项。安装后重新打开 Windows PowerShell。
2. 在同一个窗口执行以下命令。前两条版本查询应分别显示 Node 和 npm 版本。最后一条按锁文件重新安装依赖，可能需要几分钟。

```powershell
Set-Location -LiteralPath 'D:\ai-ledger'
node --version
npm --version
npm ci
npx wrangler --version
```

若提示禁止运行 npm.ps1，可在当前窗口先执行以下两行，再重试。关闭窗口后别名自动消失。

```powershell
Set-Alias -Name npm -Value npm.cmd
Set-Alias -Name npx -Value npx.cmd
```

3. 在 [Cloudflare 控制台](https://dash.cloudflare.com/) 注册、验证邮箱，开启双重验证并保存恢复码。选择 Workers Free 和 D1 免费额度，通常无需绑卡。若提示购买套餐，返回检查是否选到了付费产品。域名注册和模型 API 另计费。
4. 手机只需连接自己的站点。由 Worker 在 Cloudflare 海外边缘节点直接请求 Gemini 或 GPT 官方 API，无需手机直连模型站点。实际可用性取决于节点出口、服务商支持地区、账号与配额，不能保证每个出口都能调用。

## 授权 Wrangler

```powershell
npx wrangler login
npx wrangler whoami
```

浏览器弹出授权页后，确认账号，点 Allow（允许），等终端显示登录成功。浏览器没自动打开时，复制终端给出的授权链接到本机浏览器。核对第二条命令列出的账号，下文所有步骤都选同一个账号。首次使用若要求创建 workers.dev 子域名，在「Workers 和 Pages」按引导选一个可用名称。

## 建远程 D1 并填回数据库编号

```powershell
npx wrangler d1 create ai-ledger-db
```

1. 找到返回配置中 `database_id` 后的 UUID，复制引号内的完整内容。不要复制 Account ID。若问是否自动添加绑定，选否，项目已有绑定。
2. 若提示同名库已存在，执行 `npx wrangler d1 list`，确认确实属于这个账本后取该行 UUID。已有生产库不要重建。
3. 打开配置文件。

```powershell
notepad.exe .\wrangler.jsonc
```

4. 按 Ctrl+F 查找 `00000000-0000-0000-0000-000000000000`，只把这串零替换成刚复制的 UUID。保留英文双引号和逗号。确认只有一项绑定，`binding` 为 `DB`，`database_name` 为 `ai-ledger-db`，`migrations_dir` 为 `migrations`。按 Ctrl+S 保存。
5. 执行远程迁移。核对目标库和待执行的 `0001_init.sql` 后输入 y。看到成功标记，再查待执行清单。

```powershell
npm run db:migrate:remote
npx wrangler d1 migrations list ai-ledger-db --remote
```

清单应显示没有待执行迁移。若显示找不到库，先核对账号、库名和 UUID。本地迁移不会改变云端库。

## 设置登录口令和模型密钥

在私人电脑运行下面**一整行**。它用系统加密随机数生成器产生 16 字节，转为 **32 位十六进制字符**。把输出存进密码管理器，稍后要填到 iPhone。不要把终端截图发给别人。

```powershell
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); $bytes = New-Object byte[] 16; try { $rng.GetBytes($bytes); [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant() } finally { $rng.Dispose() }
```

每次执行一条，看到输入提示再粘贴值，按回车。只填值，不带引号、变量名或 Bearer 前缀。首次若询问是否创建同名 Worker，确认名称为 `ai-ledger` 后选 y。若账号已有其他同名应用，先核实归属，避免覆盖。

| Secret | 填什么 | 用途 |
| --- | --- | --- |
| `APP_ACCESS_PIN` | 密码管理器随机生成的 6 位数字，避开生日、连号、重复数字 | 网页解锁，当前键盘只接受 6 位 |
| `API_BEARER_TOKEN` | 上一步的 32 个字符 | 快捷指令访问账本 |
| `GEMINI_API_KEY` | [Google AI Studio](https://aistudio.google.com/apikey) 创建的 API Key | 选用 Gemini 时填 |
| `OPENAI_API_KEY` | [OpenAI 平台](https://platform.openai.com/api-keys) 创建的项目密钥，或兼容服务自己的密钥 | 选用 GPT 时填，ChatGPT 订阅不含 API 额度 |

先配置两项必需的凭据。

```powershell
npx wrangler secret put APP_ACCESS_PIN
npx wrangler secret put API_BEARER_TOKEN
```

只用 Gemini 执行第一行，只用 GPT 执行第二行，两者都用就逐行执行。不要为空缺项填写示例字符串。

```powershell
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put OPENAI_API_KEY
```

执行 `npx wrangler secret list` 核对名称。项目中的 `.dev.vars.example` 仅作本地示例，线上不会自动读取。真实密钥不要放进 `wrangler.jsonc`、仓库或前端。

### 选择模型与控制调用次数

用记事本打开前面的配置，在 `vars` 中按需修改，保留字符串双引号。保存后执行下一节发布。

- `AI_PROVIDER` 默认 `auto`，优先 Gemini，再尝试 OpenAI，缺少密钥的会跳过。两者都不可用时使用内置规则。网页设置里指定的非 auto 选项优先。要确保只发往一家，仅配置该家的 Key。
- 默认模型为 `gemini-2.5-flash` 和 `gpt-4o-mini`。若账号无权使用，在 `GEMINI_MODEL` 或 `OPENAI_MODEL` 填平台实际可用的模型 ID。
- `OPENAI_BASE_URL` 默认为 `https://api.openai.com/v1`。使用可信兼容中转时填其提供的 API 根地址，如 `https://api.example.com/v1`。程序自动追加 `/chat/completions`，请勿重复填写。确认支持严格 JSON Schema，且密钥和模型与中转匹配。中转可接触请求内容，只交给可信服务。
- `DAILY_AI_LIMIT` 默认 `"50"`，个人试用可设 `"10"`，设 `"0"` 可停用远程 AI 调用。达到每日上限后走规则兜底，留意待确认账单。次数上限不能直接换算成费用上限。

## 一键发布与验收

```powershell
npm run deploy
```

脚本先构建网页再发布 Worker 和静态文件。复制终端输出的 HTTPS 站点根地址。执行下面第一行后按提示粘贴地址，别加 /health。

```powershell
$site = (Read-Host '粘贴站点根地址').Trim().TrimEnd('/')
Invoke-RestMethod -Uri "$site/health" -Method Get
(Invoke-WebRequest -UseBasicParsing -Uri "$site/robots.txt").Content
(Invoke-WebRequest -UseBasicParsing -Uri "$site/health").Headers['X-Robots-Tag']
```

第一项应显示 `ok` 为 `True`，原始 JSON 为 `{"ok":true}`。后两项应包含 `Disallow: /` 和 `noindex, nofollow`。健康检查只证明 Worker 能响应。再打开首页，输入 PIN，手动记一笔测试账，刷新确认还在，再删除测试账。远程模型请用[快捷指令手册](IPHONE_SHORTCUTS.md)中的预览方式单独验证。

## 绑定自定义域名，改善国内手机访问

1. 在阿里云或腾讯云购买域名，完成注册商要求的实名认证。优先选新域名。若已有网站或邮箱，先备份并逐条核对 A、CNAME、MX、TXT 等记录，避免换 DNS 后中断服务。
2. 在 Cloudflare 选「添加域」输入根域名，例如 `example.com`，选 Free。核对扫描出的 DNS 记录，复制系统分配的两条 Nameservers。旧 DNS 若已启用 DNSSEC，先按注册商指引撤销旧 DS，待生效后切换，接入完成再重新启用。
3. 回注册商「域名列表 → 管理 → 修改 DNS 服务器」，将旧服务器替换成这两条，保存。不要把它们填成普通解析记录。回 Cloudflare 等状态变为 Active，可能需要数小时。
4. 进入「Workers 和 Pages → ai-ledger → 设置 → 域和路由 → 添加 → 自定义域（Custom Domain）」。填未占用的冷门子域名，如 `bill-k7q9.example.com`，换成自己的根域名，不带协议或路径。确认添加，等待自动创建 DNS 记录并签发证书。
5. iPhone 关闭 Wi-Fi，用蜂窝网络访问新域名的 `https://bill-k7q9.example.com/health`。看到 JSON 后再打开首页，并把快捷指令统一改成新域名。不要忽略证书警告。

使用境外节点、未接入中国大陆境内托管或加速服务时，通常无需为该部署办理 ICP 备案。若改用大陆节点，请按接入商和当地要求办理。自定义域名可改善部分网络对 workers.dev 的访问问题，无法保证所有运营商始终可达。

## 安全与防刷自查表

- [ ] 使用独立随机 6 位 PIN 和 32 位 Bearer。PIN 空间有限，避免公开站点地址。可在 Cloudflare 域名的安全规则中对 `/api/auth/login` 的频繁 POST 按 IP 限速。若只保护自定义域名，检查 workers.dev 是否仍可绕过该规则，确认新域名可用后再按需关闭备用入口。
- [ ] 检查每日 AI 硬限。每个模型平台分别设置每月 **2～5 美元**消费硬顶（若支持）。若只有预算告警，超额仍可能扣费。优先用可停用的低额预付额度、关闭自动充值并启用告警，留意延迟结算。必须严格零超支时先关闭远程 AI。
- [ ] 已验证 robots.txt 和 Worker 响应头。它们只劝阻爬虫，静态资源也可能直接由平台返回。不要把冷门域名或禁止索引当作鉴权。
- [ ] 泄露时重新执行对应的 `wrangler secret put` 命令。Session 签名同时依赖 PIN 和 Bearer，任一更换生效后，旧 Session 在下次鉴权时失效，所有设备重新解锁。只改 PIN 时旧 Bearer 仍可用。若快捷指令外泄，必须更换 Bearer 并更新所有指令。

## 后续升级与数据保护

前端或后端代码更新后，在项目根目录运行 `npm run deploy` 即可。若依赖锁文件也变了，先执行 `npm ci`。保持原来的 D1 绑定和 UUID，普通发布不会重建账本。

数据库升级先备份。下列导出文件包含私人账目，应移至安全位置，切勿提交到仓库。

```powershell
$backup = "ai-ledger-$(Get-Date -Format yyyyMMdd-HHmmss).sql"
npx wrangler d1 export ai-ledger-db --remote --output $backup
Get-Item -LiteralPath $backup
```

1. 确认导出成功且文件非空。保留 `0001_init.sql`，下一次只新增 `migrations/0002_描述.sql`，以后依次递增。优先新增表或可为空、有默认值的列，先在测试库验证旧记录仍能读取。
2. 执行 `npm run db:migrate:remote`，确认只列出预期的新迁移。D1 会跳过已经应用的迁移。若代码也依赖新字段，先完成兼容旧版本的迁移，再发布代码。
3. 核对旧账、总额和新功能。迁移中的删表、删列、覆盖更新仍可能毁损数据。发现异常立即停止写入，先在独立库验证备份恢复，避免直接覆盖生产库。
