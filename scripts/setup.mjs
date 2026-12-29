#!/usr/bin/env node
/**
 * AI Ledger 跨平台一键交互式部署脚本（Windows / macOS / Linux）
 * 自动完成：复制配置 -> 登录 Cloudflare -> 建云端 D1 库 -> 建表迁移 -> 构建部署 -> 写入加密密钥
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE_CFG = path.join(ROOT, 'wrangler.example.jsonc');
const LIVE_CFG = path.join(ROOT, 'wrangler.jsonc');
const DEV_VARS = path.join(ROOT, '.dev.vars');
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';
const PLACEHOLDER_TOKEN = 'dev-shortcut-token-change-me-32ch';
const DB_NAME = 'ai-ledger-db';
const IS_WIN = process.platform === 'win32';
const BASE_ENV = { ...process.env, WRANGLER_HIDE_BANNER: 'true' };

function runCapture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    env: BASE_ENV,
    encoding: 'utf8',
    shell: IS_WIN,
    ...opts,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    combined: `${res.stdout ?? ''}\n${res.stderr ?? ''}`,
  };
}

function runInherit(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    env: BASE_ENV,
    stdio: 'inherit',
    shell: IS_WIN,
  });
  return res.status ?? 1;
}

function randomPin() {
  return String(crypto.randomInt(100000, 1000000));
}

function randomToken() {
  return crypto.randomBytes(16).toString('hex');
}

function readDatabaseId(text) {
  const m = text.match(/"database_id"\s*:\s*"([^"]+)"/);
  return m ? m[1] : '';
}

function replaceDatabaseId(text, newId) {
  return text.replace(/"database_id"\s*:\s*"[^"]+"/, `"database_id": "${newId}"`);
}

function extractWorkersUrl(text) {
  const m = text.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
  return m ? m[0] : '';
}

function readDevVars(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) vars[key] = val;
  }
  return vars;
}

function listRemoteSecretNames() {
  const names = new Set();
  const res = runCapture('npx', ['wrangler', 'secret', 'list', '--format', 'json']);
  if (res.status === 0) {
    try {
      const parsed = JSON.parse(res.stdout.trim());
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.name === 'string') names.add(item.name);
        }
        return names;
      }
    } catch {
      // fallback to plain text parse
    }
  }
  const fallback = runCapture('npx', ['wrangler', 'secret', 'list']);
  if (fallback.status === 0) {
    for (const key of ['APP_ACCESS_PIN', 'API_BEARER_TOKEN', 'GEMINI_API_KEY', 'OPENAI_API_KEY']) {
      if (new RegExp(`\\b${key}\\b`).test(fallback.combined)) names.add(key);
    }
  }
  return names;
}

function maskSecret(val, head = 2, tail = 2) {
  if (!val) return '';
  if (val.length <= head + tail) return '*'.repeat(val.length);
  return `${val.slice(0, head)}***${val.slice(-tail)}`;
}

async function probeHealth(siteUrl) {
  if (!siteUrl || !siteUrl.startsWith('https://')) return null;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${siteUrl.replace(/\/+$/, '')}/health`, { signal: controller.signal });
    const ms = Date.now() - started;
    if (!res.ok) return { ok: false, ms, reason: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    return data?.ok === true ? { ok: true, ms } : { ok: false, ms, reason: '响应异常' };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, reason: err instanceof Error ? err.message : '连接超时' };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=================================================');
    console.log('       AI Ledger 私人记账 · 一键部署向导');
    console.log('=================================================\n');

    // 1. 确保 wrangler.jsonc 存在
    if (!fs.existsSync(LIVE_CFG)) {
      if (!fs.existsSync(EXAMPLE_CFG)) {
        throw new Error('缺少 wrangler.example.jsonc，无法初始化配置。');
      }
      fs.copyFileSync(EXAMPLE_CFG, LIVE_CFG);
      console.log('✅ 已从 wrangler.example.jsonc 创建本地 wrangler.jsonc');
    } else {
      console.log('✅ 检测到已有本地 wrangler.jsonc，将沿用现有配置');
    }

    // 2. 检查 Cloudflare 登录状态
    console.log('\n[1/5] 检查 Cloudflare 登录状态...');
    const whoami = runCapture('npx', ['wrangler', 'whoami']);
    if (whoami.status !== 0 || /not authenticated/i.test(whoami.combined)) {
      console.log('👉 尚未登录 Cloudflare，即将打开浏览器，请登录账号并点击「Allow（允许）」...');
      const code = runInherit('npx', ['wrangler', 'login']);
      if (code !== 0) throw new Error('Cloudflare 授权未完成，请重试。');
    } else {
      console.log('✅ Cloudflare 已登录');
    }

    // 3. 创建或复用云端 D1 数据库
    console.log('\n[2/5] 检查/创建云端 D1 数据库...');
    let cfgText = fs.readFileSync(LIVE_CFG, 'utf8');
    let dbId = readDatabaseId(cfgText);
    if (!dbId || dbId === PLACEHOLDER_ID) {
      const listRes = runCapture('npx', ['wrangler', 'd1', 'list', '--json']);
      if (listRes.status === 0) {
        try {
          const dbs = JSON.parse(listRes.stdout.trim());
          const found = Array.isArray(dbs) ? dbs.find((d) => d?.name === DB_NAME) : null;
          if (found?.uuid) {
            dbId = found.uuid;
            console.log(`✅ 复用已有云端数据库 ${DB_NAME} (${dbId})`);
          }
        } catch {
          // ignore JSON parse fallback
        }
      }
      if (!dbId || dbId === PLACEHOLDER_ID) {
        console.log(`正在创建云端数据库 ${DB_NAME}...`);
        const createRes = runCapture('npx', ['wrangler', 'd1', 'create', DB_NAME], { input: 'n\n' });
        const uuidMatch = createRes.combined.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (createRes.status !== 0 || !uuidMatch) {
          console.error(createRes.combined);
          throw new Error('创建 D1 数据库失败，请检查上方报错。');
        }
        dbId = uuidMatch[0];
        console.log(`✅ 已创建云端数据库 ${DB_NAME} (${dbId})`);
      }
      cfgText = replaceDatabaseId(cfgText, dbId);
      fs.writeFileSync(LIVE_CFG, cfgText, 'utf8');
      console.log('✅ 已将数据库 ID 写入本地 wrangler.jsonc（已被 .gitignore 忽略）');
    } else {
      console.log(`✅ wrangler.jsonc 已绑定数据库 ID: ${dbId}`);
    }

    // 4. 执行云端建表迁移
    console.log('\n[3/5] 执行云端数据库建表迁移...');
    const migRes = runCapture('npx', ['wrangler', 'd1', 'migrations', 'apply', DB_NAME, '--remote'], { input: 'y\n' });
    if (migRes.status !== 0) {
      console.error(migRes.combined);
      throw new Error('云端建表迁移失败，请检查上方报错。');
    }
    console.log('✅ 云端数据库表结构已就绪');

    // 5. 构建前端并部署 Worker（兼容新账号注册 workers.dev 子域）
    console.log('\n[4/5] 构建前端并部署到 Cloudflare Workers...');
    let siteUrl = '';
    while (true) {
      const depRes = runCapture('npm', ['run', 'deploy']);
      if (depRes.status === 0) {
        siteUrl = extractWorkersUrl(depRes.combined);
        console.log(`✅ Worker 部署成功${siteUrl ? `：${siteUrl}` : ''}`);
        break;
      }
      if (/workers\.dev subdomain/i.test(depRes.combined)) {
        const onboard = depRes.combined.match(/https:\/\/dash\.cloudflare\.com\/[^\s]+/i)?.[0] || 'https://dash.cloudflare.com/';
        console.log('\n⚠️  首次使用 Cloudflare Workers 需要先在网页里选一个免费的 *.workers.dev 子域名。');
        console.log(`👉 请在浏览器打开：${onboard}`);
        console.log('   进入「Workers 和 Pages」，选好子域名（建议避开个人隐私数字）并保存。');
        await rl.question('\n完成后按回车继续自动部署...');
        continue;
      }
      console.error(depRes.combined);
      throw new Error('构建或部署失败，请检查上方报错。');
    }

    // 6. 配置加密密钥（幂等化：检测 .dev.vars 与云端已有 Secrets，默认保留不覆写）
    console.log('\n[5/5] 配置你的私人密钥（仅加密存入 Cloudflare Secrets，不落盘到代码）');
    const devVars = readDevVars(DEV_VARS);
    const remoteSecrets = listRemoteSecretNames();
    const devPin = /^\d{6}$/.test(devVars.APP_ACCESS_PIN ?? '') ? devVars.APP_ACCESS_PIN : '';
    const rawDevToken = (devVars.API_BEARER_TOKEN ?? '').trim();
    const devToken = rawDevToken && rawDevToken !== PLACEHOLDER_TOKEN ? rawDevToken : '';
    const devGemini = (devVars.GEMINI_API_KEY ?? '').trim();

    const hasRemotePin = remoteSecrets.has('APP_ACCESS_PIN');
    const hasRemoteToken = remoteSecrets.has('API_BEARER_TOKEN');
    const hasRemoteGemini = remoteSecrets.has('GEMINI_API_KEY');

    const secretsToUpload = {};
    let pinDisplay = '';
    let tokenDisplay = '';
    let geminiStatus = '';

    // 6.1 APP_ACCESS_PIN
    if (devPin || hasRemotePin) {
      const srcHint = devPin
        ? `.dev.vars（${maskSecret(devPin, 1, 1)}）${hasRemotePin ? '且云端已配置' : ''}`
        : '云端已配置';
      console.log(`✅ 检测到已有 APP_ACCESS_PIN（${srcHint}），默认保留不覆写。`);
      while (true) {
        const ans = (await rl.question('👉 直接回车保留现有 PIN（或输入新的 6 位数字覆盖）: ')).trim();
        if (!ans) {
          if (hasRemotePin) {
            pinDisplay = '沿用已有 PIN（未覆写）';
          } else {
            secretsToUpload.APP_ACCESS_PIN = devPin;
            pinDisplay = `${devPin}（沿用 .dev.vars）`;
          }
          break;
        }
        if (/^\d{6}$/.test(ans)) {
          secretsToUpload.APP_ACCESS_PIN = ans;
          pinDisplay = ans;
          break;
        }
        console.log('   ❌ PIN 必须是 6 位纯数字，请重新输入。');
      }
    } else {
      while (true) {
        const ans = (await rl.question('👉 请输入 6 位数字网页解锁 PIN（直接回车将随机生成）: ')).trim();
        if (!ans) {
          const pin = randomPin();
          secretsToUpload.APP_ACCESS_PIN = pin;
          pinDisplay = pin;
          console.log(`   已随机生成 PIN：${pin}`);
          break;
        }
        if (/^\d{6}$/.test(ans)) {
          secretsToUpload.APP_ACCESS_PIN = ans;
          pinDisplay = ans;
          break;
        }
        console.log('   ❌ PIN 必须是 6 位纯数字，请重新输入。');
      }
    }

    // 6.2 API_BEARER_TOKEN
    if (devToken || hasRemoteToken) {
      const srcHint = devToken
        ? `.dev.vars（${maskSecret(devToken, 4, 4)}）${hasRemoteToken ? '且云端已配置' : ''}`
        : '云端已配置';
      console.log(`✅ 检测到已有快捷指令 Token（${srcHint}），默认保留不覆写，防止冲断现有 iPhone 快捷指令。`);
      const ans = (await rl.question('👉 直接回车保留现有 Token（输入 reset 重新生成新 Token）: ')).trim();
      if (/^reset$/i.test(ans)) {
        const token = randomToken();
        secretsToUpload.API_BEARER_TOKEN = token;
        tokenDisplay = `Bearer ${token}`;
        console.log(`✅ 已重新生成 32 位快捷指令 Token：${token}`);
      } else if (hasRemoteToken) {
        tokenDisplay = '沿用已有 Token（未覆写，快捷指令无需修改）';
      } else {
        secretsToUpload.API_BEARER_TOKEN = devToken;
        tokenDisplay = `Bearer ${devToken}（沿用 .dev.vars）`;
      }
    } else {
      const token = randomToken();
      secretsToUpload.API_BEARER_TOKEN = token;
      tokenDisplay = `Bearer ${token}`;
      console.log(`✅ 已生成 32 位随机快捷指令 Token：${token}`);
    }

    // 6.3 可选 GEMINI_API_KEY
    console.log('\n（可选）如果你有 Google Gemini API Key，可以直接填上去开启云端 AI 解析；');
    console.log('免费领取地址：https://aistudio.google.com/api-keys （没有可直接回车跳过，内置本地规则照常可用）');
    if (hasRemoteGemini) {
      const ans = (await rl.question('👉 云端已配置 GEMINI_API_KEY，直接回车保留（或粘贴新 Key 覆盖）: ')).trim();
      if (ans) {
        secretsToUpload.GEMINI_API_KEY = ans;
        geminiStatus = '已更新 Gemini API Key';
      } else {
        geminiStatus = '沿用云端已有 Gemini API Key';
      }
    } else if (devGemini) {
      const ans = (await rl.question(`👉 检测到 .dev.vars 有 GEMINI_API_KEY（${maskSecret(devGemini, 4, 4)}），回车复用（输入 skip 跳过或粘贴新 Key）: `)).trim();
      if (/^skip$/i.test(ans)) {
        geminiStatus = '未配置（使用内置本地规则，随时可运行 npx wrangler secret put GEMINI_API_KEY 补配）';
      } else {
        secretsToUpload.GEMINI_API_KEY = ans || devGemini;
        geminiStatus = '已启用 Gemini';
      }
    } else {
      const geminiKey = (await rl.question('👉 请输入 GEMINI_API_KEY（可留空回车跳过）: ')).trim();
      if (geminiKey) {
        secretsToUpload.GEMINI_API_KEY = geminiKey;
        geminiStatus = '已启用 Gemini';
      } else {
        geminiStatus = '未配置（使用内置本地规则，随时可运行 npx wrangler secret put GEMINI_API_KEY 补配）';
      }
    }

    if (Object.keys(secretsToUpload).length > 0) {
      const tmpFile = path.join(os.tmpdir(), `ai-ledger-secrets-${Date.now()}-${process.pid}.json`);
      try {
        fs.writeFileSync(tmpFile, JSON.stringify(secretsToUpload), 'utf8');
        const secRes = runCapture('npx', ['wrangler', 'secret', 'bulk', tmpFile]);
        if (secRes.status !== 0) {
          console.error(secRes.combined);
          throw new Error('写入 Cloudflare Secrets 失败。');
        }
      } finally {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
      console.log(`✅ 已安全写入 Cloudflare Secrets（${Object.keys(secretsToUpload).join(', ')}）`);
    } else {
      console.log('✅ 已有密钥全部保留未覆写，现有网页登录与快捷指令不受影响。');
    }

    // 7. 连通性自检与自定义域名引导
    const finalSite = siteUrl || 'https://ai-ledger.<你的子域>.workers.dev';
    if (siteUrl) {
      console.log('\n🔍 正在检测当前网络对新站点的连通性...');
      const probe = await probeHealth(siteUrl);
      if (probe?.ok) {
        console.log(`✅ 当前网络可正常访问 ${siteUrl}/health（延迟 ${probe.ms}ms）`);
      } else if (probe) {
        console.log(`⚠️  当前直连 ${siteUrl}/health 超时或受阻（${probe.reason}，${probe.ms}ms）。`);
        console.log('   国内运营商通常对 *.workers.dev 不稳定，强烈建议绑定自己的自定义域名实现免 VPN 直连！');
      }
    }

    // 8. 输出最终使用信息
    console.log('\n=================================================');
    console.log('  🎉 部署完成！请妥善保存以下私人信息：');
    console.log('=================================================');
    console.log(`  网页访问地址 : ${finalSite}`);
    console.log(`  网页解锁 PIN : ${pinDisplay}`);
    console.log(`  快捷指令网址 : ${finalSite}/api/ingest`);
    console.log(`  快捷指令标头 : ${tokenDisplay}`);
    console.log(`  AI 云端解析  : ${geminiStatus}`);
    console.log('=================================================');
    console.log('\n📱 下一步（iPhone 30 秒搞定自动记账）：');
    console.log('  1. iPhone Safari 打开上面的「网页访问地址」，输入 PIN 解锁，点「分享 -> 添加到主屏幕」。');
    console.log('  2. 解锁后可在「设置 -> 面容 ID / 通行密钥」一键绑定 FaceID，以后秒开无感解锁。');
    console.log('  3. 把本目录的 shortcuts/截屏记账-已签名模板.shortcut 发到 iPhone 用「快捷指令」打开，');
    console.log('     按弹窗分别粘贴上面的「快捷指令网址」和「快捷指令标头」即可！');
    console.log('\n🌐 国内免 VPN 直连建议：');
    console.log('  在 Cloudflare「Workers 和 Pages -> ai-ledger -> 设置 -> 域和路由 -> 添加自定义域」绑定自己的域名，');
    console.log('  详见保姆级图文手册：docs/CUSTOM_DOMAIN.md（以后升级只需运行 npm run upgrade）。\n');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n❌ 部署中断：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
