#!/usr/bin/env node
/**
 * AI Ledger 一键安全升级脚本（拉取更新 -> 安装依赖 -> 远端 D1 迁移 -> 构建部署 -> /health 验活）
 * 全程不触碰用户本地 wrangler.jsonc 与云端 Cloudflare Secrets。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function readDatabaseId(text) {
  const m = text.match(/"database_id"\s*:\s*"([^"]+)"/);
  return m ? m[1] : '';
}

function extractWorkersUrl(text) {
  const m = text.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
  return m ? m[0] : '';
}

async function checkHealth(baseUrl) {
  const target = `${baseUrl.replace(/\/+$/, '')}/health`;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(target, { signal: controller.signal, headers: { Accept: 'application/json' } });
    const ms = Date.now() - started;
    if (!res.ok) return { ok: false, ms, reason: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    if (data && data.ok === true) return { ok: true, ms };
    return { ok: false, ms, reason: '响应格式不符' };
  } catch (err) {
    const ms = Date.now() - started;
    return { ok: false, ms, reason: err instanceof Error ? err.message : '连接超时' };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  console.log('\n=================================================');
  console.log('        AI Ledger 私人记账 · 一键安全升级');
  console.log('=================================================\n');

  if (!fs.existsSync(LIVE_CFG)) {
    throw new Error('未检测到本地 wrangler.jsonc，请先运行 npm run setup 完成首次部署。');
  }
  const dbId = readDatabaseId(fs.readFileSync(LIVE_CFG, 'utf8'));
  if (!dbId || dbId === PLACEHOLDER_ID) {
    throw new Error('wrangler.jsonc 中的 database_id 仍为占位值，请先运行 npm run setup。');
  }

  // 1. 拉取代码更新（若为 git 仓库）
  console.log('[1/5] 检查并拉取最新代码...');
  if (fs.existsSync(path.join(ROOT, '.git'))) {
    const status = runCapture('git', ['status', '--porcelain']);
    if (status.stdout.trim()) {
      console.log('⚠️  检测到本地有未提交修改，跳过自动 git pull（避免覆盖你的魔改）。');
    } else {
      const pullCode = runInherit('git', ['pull', '--ff-only']);
      if (pullCode !== 0) {
        console.log('⚠️  git pull --ff-only 未成功，请先检查本地分支状态后再试；本次继续使用当前代码。');
      } else {
        console.log('✅ 代码已同步到最新版本');
      }
    }
  } else {
    console.log('ℹ️  当前目录非 Git 仓库（可能为 ZIP 解压），跳过 git pull。');
  }

  // 2. 安装/更新依赖
  console.log('\n[2/5] 更新项目依赖（npm install）...');
  if (runInherit('npm', ['install']) !== 0) {
    throw new Error('npm install 失败，请检查网络连接后重试。');
  }
  console.log('✅ 依赖已就绪');

  // 3. 远端 D1 增量迁移（只增不改，不丢历史账单）
  console.log('\n[3/5] 执行云端 D1 增量迁移...');
  const migRes = runCapture('npx', ['wrangler', 'd1', 'migrations', 'apply', DB_NAME, '--remote'], { input: 'y\n' });
  if (migRes.status !== 0) {
    console.error(migRes.combined);
    throw new Error('云端 D1 迁移失败，请检查上方报错。');
  }
  console.log('✅ 云端数据库结构已同步至最新');

  // 4. 构建前端并部署 Worker（绝不改动已有 Cloudflare Secrets）
  console.log('\n[4/5] 构建前端并发布 Worker（保留全部既有密钥）...');
  const depRes = runCapture('npm', ['run', 'deploy']);
  if (depRes.status !== 0) {
    console.error(depRes.combined);
    throw new Error('构建或部署失败，请检查上方报错。');
  }
  const customArg = process.argv.find((arg) => arg.startsWith('https://')) || process.env.AI_LEDGER_URL || '';
  const detectedUrl = customArg || extractWorkersUrl(depRes.combined);
  console.log(`✅ Worker 部署成功${detectedUrl ? `：${detectedUrl}` : ''}`);

  // 5. /health 连通性验活
  console.log('\n[5/5] 验证线上服务健康状态（/health）...');
  if (detectedUrl) {
    const check = await checkHealth(detectedUrl);
    if (check.ok) {
      console.log(`✅ 线上服务响应正常（${detectedUrl}/health，耗时 ${check.ms}ms）`);
    } else {
      console.log(`⚠️  未能直连 ${detectedUrl}/health（${check.reason}，耗时 ${check.ms}ms）。`);
      console.log('   若使用 *.workers.dev 且当前未开代理，这属于正常现象；建议按 docs/CUSTOM_DOMAIN.md 绑定自定义域名实现国内免 VPN 直连。');
    }
  } else {
    console.log('ℹ️  未从部署输出中解析到站点地址，可手动访问你的站点 /health 确认。');
  }

  console.log('\n=================================================');
  console.log('  🎉 升级完成！你的 PIN、快捷指令 Token 与历史账单均保持不变。');
  console.log('  📱 iPhone 提示：联网打开主屏幕「AI 记账」等 2 秒后彻底关闭重开一次，即可刷新至最新离线缓存。');
  console.log('=================================================\n');
}

main().catch((err) => {
  console.error(`\n❌ 升级中断：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
