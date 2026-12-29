# 国内免 VPN 直连指南：绑定自有自定义域名

Cloudflare 免费分配的 `*.workers.dev` 子域名在中国大陆运营商网络下经常超时、丢包或无法直连，导致不开代理时 iPhone 快捷指令记账失败、打开主屏幕 App 无法同步。

**绑定一个属于自己的自定义域名**（如 `bill-k7q9.yourdomain.com`），即可在多数中国大陆移动/宽带网络下直接访问你的私有账本，并且通常无需办理 ICP 备案（因为 Worker 依然运行在 Cloudflare 境外边缘节点，未接入中国大陆境内托管/加速）。

---

## 一、准备一个域名（10~40 元/年）

任选以下渠道注册一个低价域名即可（推荐 `.xyz`、`.top`、`.me`、`.cc` 或常规 `.com`）：

- **Cloudflare Registrar**（按成本价续费无溢价，可直接跳过第二步托管 DNS）
- **阿里云（万网）** / **腾讯云（DNSPod）** / **Namesilo / Porkbun**

> 💡 **隐私与防扫描小技巧**：
> 1. 建议不要用包含姓名、生日、手机号的域名；
> 2. 账本入口使用一个**冷门二级前缀**，例如 `ledger-m8x2.yourdomain.com` 或 `note-7q3a.yourdomain.com`，不要用 `pay.`、`money.`、`ledger.` 等容易被扫描器猜到的词。

---

## 二、将域名 DNS 托管到 Cloudflare（免费）

如果你是在 Cloudflare Registrar 购买的域名，请直接跳到「三、给 Worker 绑定自定义域」。

1. 登录 [Cloudflare 控制台](https://dash.cloudflare.com/) → 点击顶部「**添加站点 / Add a domain**」。
2. 输入你的**根域名**（例如 `yourdomain.com`，不要带 `https://` 或子域名前缀）→ 选择 **Free（0 元免费套餐）** → 继续。
3. 核对 Cloudflare 扫描出的现有 DNS 记录（如果该域名已有其他网站或邮箱，务必逐条检查 A / CNAME / MX / TXT 记录完整保留）。
4. 记下 Cloudflare 分配给你的 **2 条 Nameservers**（形如 `alice.ns.cloudflare.com` 和 `bob.ns.cloudflare.com`）。
5. 回到原域名注册商控制台：
   - **阿里云**：域名控制台 → 域名列表 → 管理 → **DNS 修改 → 修改 DNS 服务器** → 填入上述 2 条 Nameservers 保存；
   - **腾讯云**：我的域名 → 管理 → **DNS 解析 → 修改 DNS 服务器** → 填入上述 2 条保存。
   - ⚠️ **注意**：如果原域名开启过 **DNSSEC**，必须先在原注册商关闭 DNSSEC 并等待生效后再切换，否则会导致域名无法解析。
6. 回到 Cloudflare 控制台点击「检查名称服务器」，通常 **5 分钟 ~ 2 小时** 内状态会变为 **Active（有效）**。

---

## 三、给 Worker 绑定自定义域（自动签发 HTTPS）

1. 在 Cloudflare 控制台左侧进入 **计算（Workers）→ Workers 和 Pages** → 点击你的 `ai-ledger` Worker。
2. 切到顶部 **「设置（Settings）」→「域和路由（Domains & Routes）」**。
3. 点击右上角 **「添加（Add）」→「自定义域（Custom Domain）」**。
4. 输入你想给账本用的冷门子域名，例如：
   ```text
   bill-k7q9.yourdomain.com
   ```
   （只填域名，不要带 `https://` 或路径）。
5. 点击 **「添加域」**。Cloudflare 会自动为你创建 DNS 记录并免费签发 HTTPS SSL 证书，通常 **1~3 分钟** 状态变为 **Active**。

---

## 四、实测国内蜂窝网络直连

1. **手机关闭 Wi-Fi 且关闭代理/VPN**，仅用中国大陆 4G/5G 流量。
2. 用 Safari 打开：
   ```text
   https://bill-k7q9.yourdomain.com/health
   ```
3. 页面直接返回 `{"ok":true}` 即说明直连打通！
4. 也可以在电脑 PowerShell（未开代理）下执行连通性与安全头校验：
   ```powershell
   $site = "https://bill-k7q9.yourdomain.com"
   Invoke-RestMethod -Uri "$site/health"
   (Invoke-WebRequest -UseBasicParsing -Uri "$site/health").Headers['Strict-Transport-Security']
   ```

---

## 五、进阶安全：关闭 `workers.dev` 备用入口（防绕过）

自定义域名验证完全稳定后，建议关闭默认的 `*.workers.dev` 路由，避免有人绕过你在自定义域名下配置的 Cloudflare WAF / 限速规则直接访问 Worker：

1. 进入 **Workers 和 Pages → `ai-ledger` → 设置 → 域和路由**。
2. 找到 `ai-ledger.<你的子域>.workers.dev` 这一行。
3. 点击右侧开关或「禁用（Disable）」将其关闭。

> 关闭后，以后执行 `npm run upgrade` 时可在命令行附带自定义域名做 `/health` 验活：
> ```bash
> npm run upgrade -- https://bill-k7q9.yourdomain.com
> ```

---

## 六、换域名后的 4 步迁移清单（必看）

因为浏览器缓存、离线队列与 WebAuthn 通行密钥（FaceID/TouchID）都是**按域名（Origin / RP ID）严格隔离**的，切换到新域名后请按顺序完成：

1. **先同步旧域名离线队列**：打开旧域名主屏幕 App，确认「设置 → 离线同步队列」待同步为 `0` 笔后再删除旧桌面图标。
2. **用新域名重新添加到主屏幕**：iPhone Safari 打开 `https://bill-k7q9.yourdomain.com` → 输入 6 位 PIN 解锁 → 底部「分享 → 添加到主屏幕」。
3. **重新绑定 FaceID / Passkey**：因为通行密钥与域名绑定，进入新域名 App 的「设置 → 面容 ID / 通行密钥」点击一键绑定当前设备即可恢复无感秒开。
4. **更新 iPhone 快捷指令地址**：打开「快捷指令」App，把以下指令里的 URL 域名部分统一替换为新域名（`Authorization: Bearer ...` 令牌保持不变）：
   - 截屏记账：`https://bill-k7q9.yourdomain.com/api/ingest`
   - Apple Pay 自动化：`https://bill-k7q9.yourdomain.com/api/ingest`
   - 语音记账：`https://bill-k7q9.yourdomain.com/api/ingest`
   - 语音一键撤销（如有）：`https://bill-k7q9.yourdomain.com/api/transactions/latest`

---

## 七、常见问题

- **Q：绑定自定义域后还需要配置 CORS 或改后端代码吗？**
  - 不需要。前端 PWA 与后端 API 同源托管在同一个 Worker 上，WebAuthn `rpId` 与 `expectedOrigin` 也会自动跟随新域名生效。
- **Q：换域名会影响 Cloudflare D1 里的历史账单吗？**
  - 完全不会。所有流水、报销池、借还、账户、预算、固定账单和密钥都在你的 Cloudflare D1 与 Worker Secrets 里，换域名只是换了一扇更顺畅的门。
- **Q：能否再加一道 Cloudflare WAF 限速？**
  - 可以。服务端 v0.4+ 已内置 D1 按 IP 阶梯锁定（`/api/auth/login` 与 `/api/auth/passkey/login/verify` 失败 >=5 次即触发 429 锁定）。若希望在边缘层再拦一层，可在 Cloudflare 域名 →「安全性 → WAF → 速率限制规则」对 `/api/auth/*` 增加按 IP 的请求频率限制。
