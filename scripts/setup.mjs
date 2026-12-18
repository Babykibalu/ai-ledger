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
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';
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

    // 6. 配置加密密钥（PIN / Token / 可选 AI Key）
    console.log('\n[5/5] 配置你的私人密钥（仅加密存入 Cloudflare Secrets，不落盘到代码）');
    let pin = '';
    while (true) {
      const ans = (await rl.question('👉 请输入 6 位数字网页解锁 PIN（直接回车将随机生成）: ')).trim();
      if (!ans) {
        pin = randomPin();
        console.log(`   已随机生成 PIN：${pin}`);
        break;
      }
      if (/^\d{6}$/.test(ans)) {
        pin = ans;
        break;
      }
      console.log('   ❌ PIN 必须是 6 位纯数字，请重新输入。');
    }

    const token = randomToken();
    console.log(`✅ 已生成 32 位随机快捷指令 Token：${token}`);

    console.log('\n（可选）如果你有 Google Gemini API Key，可以直接填上去开启云端 AI 解析；');
    console.log('免费领取地址：https://aistudio.google.com/api-keys （没有可直接回车跳过，内置本地规则照常可用）');
    const geminiKey = (await rl.question('👉 请输入 GEMINI_API_KEY（可留空回车跳过）: ')).trim();

    const secrets = {
      APP_ACCESS_PIN: pin,
      API_BEARER_TOKEN: token,
      ...(geminiKey ? { GEMINI_API_KEY: geminiKey } : {}),
    };
    const tmpFile = path.join(os.tmpdir(), `ai-ledger-secrets-${Date.now()}-${process.pid}.json`);
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(secrets), 'utf8');
      const secRes = runCapture('npx', ['wrangler', 'secret', 'bulk', tmpFile]);
      if (secRes.status !== 0) {
        console.error(secRes.combined);
        throw new Error('写入 Cloudflare Secrets 失败。');
      }
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
    console.log('✅ 所有密钥已安全写入 Cloudflare Secrets');

    // 7. 输出最终使用信息
    const finalSite = siteUrl || 'https://ai-ledger.<你的子域>.workers.dev';
    console.log('\n=================================================');
    console.log('  🎉 部署完成！请妥善保存以下私人信息：');
    console.log('=================================================');
    console.log(`  网页访问地址 : ${finalSite}`);
    console.log(`  网页解锁 PIN : ${pin}`);
    console.log(`  快捷指令网址 : ${finalSite}/api/ingest`);
    console.log(`  快捷指令标头 : Bearer ${token}`);
    console.log(`  AI 云端解析  : ${geminiKey ? '已启用 Gemini' : '未配置（使用内置本地规则，随时可运行 npx wrangler secret put GEMINI_API_KEY 补配）'}`);
    console.log('=================================================');
    console.log('\n📱 下一步（iPhone 30 秒搞定自动记账）：');
    console.log('  1. iPhone Safari 打开上面的「网页访问地址」，输入 PIN 解锁，点「分享 -> 添加到主屏幕」。');
    console.log('  2. 把本目录的 shortcuts/截屏记账-已签名模板.shortcut 发到 iPhone 用「快捷指令」打开，');
    console.log('     按弹窗分别粘贴上面的「快捷指令网址」和「快捷指令标头」即可！\n');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n❌ 部署中断：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
