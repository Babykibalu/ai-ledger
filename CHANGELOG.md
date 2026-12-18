# 更新日志（Changelog）

本文件记录自首次建库发布（`v0.1.0`）以来面向下次发版的所有改动，便于统一发布线上版本与同步 GitHub。

## [Unreleased]（待发布改动，基线：`v0.1.0` / `89ec8a6`）

### 修复与体验优化
- **AI 财务管家支持 Markdown 渲染**（[web/src/pages/AssistantPage.tsx](web/src/pages/AssistantPage.tsx)）：修复 AI 回复中 `**加粗**`、`*斜体*`、行内代码、有序/无序列表被直接显示成纯文本星号的问题（纯 React 安全渲染，无 XSS 风险）。

---

## [v0.1.0] - 2026-12-18（首次建库发布基线：`89ec8a6`）
- 首次整理并发布至公开 GitHub 仓库（`https://github.com/Babykibalu/ai-ledger`）；
- 包含 Cloudflare Workers + D1 全栈记账后端、3 套视觉风格 PWA 前端、年报表与折线图、跨平台一键部署脚本及已签名 iOS 快捷指令模板。
