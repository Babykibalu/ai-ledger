@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo =================================================
echo      AI Ledger 私人记账 · Windows 一键部署
echo =================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先到 https://nodejs.org/ 安装 LTS 版本后再双击运行本脚本。
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo 首次运行，正在安装项目依赖（npm install）...
  call npm install
  if errorlevel 1 (
    echo [错误] 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

node scripts/setup.mjs
echo.
pause
