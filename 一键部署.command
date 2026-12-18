#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "================================================="
echo "       AI Ledger 私人记账 · macOS 一键部署"
echo "================================================="
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先到 https://nodejs.org/ 安装 LTS 版本后再双击运行。"
  read -r -p "按回车退出..."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "首次运行，正在安装项目依赖（npm install）..."
  npm install
fi

node scripts/setup.mjs
echo ""
read -r -p "全部流程已结束，按回车关闭窗口..."
