# 协作与魔改指南（Contributing）

欢迎 Fork 本项目打造属于你自己的私人记账 App，也欢迎把好用的新功能、新皮肤或 Bug 修复通过 Pull Request（PR）合并回来！

## 1. 双向同步工作流（Fork + PR）

1. **开始魔改**：点击本仓库右上角 **Fork** 到自己账号下，再 `git clone` 你的 Fork 并按 `README.md` 完成一键部署。
2. **拉取上游更新**（主仓库发新版时）：
   - 在你自己的 GitHub Fork 页面点击 **Sync fork**；
   - 本地执行：
     ```bash
     git pull
     npm install
     npm run db:migrate:remote   # 仅在新增了 migrations/*.sql 时需要
     npm run deploy
     ```
3. **贡献你的魔改**：
   - 建议从 `main` 切一条功能分支开发（例如 `git checkout -b feat/my-theme`）；
   - 推送到你的 Fork 后，点击 **Contribute → Open pull request**，简述改动点并附截图（如涉及 UI 改动）。

## 2. 四条核心规范（防冲突 & 防泄露隐私）

1. **绝不提交个人配置与密钥**：
   - `wrangler.jsonc`、`.dev.vars`、`.wrangler/` 均已在 `.gitignore` 中忽略，请勿使用 `git add -f` 强行提交。
   - 若需新增默认环境变量，请改 `wrangler.example.jsonc` 并在 PR 中说明。
2. **数据库变更只增不改**：
   - 严禁修改已有的 `migrations/0001_init.sql`；
   - 新增表或字段请按序创建 `migrations/0002_xxx.sql`，并确保字段允许为空或带默认值，保证老用户升级不丢历史账单。
3. **UI 魔改优先做成“新增皮肤 / 独立组件”**：
   - 新增主题或配色请在 `web/src/index.css` 中扩展 `data-theme` / `data-skin`，尽量避免直接破坏原有 3 套主风格，方便大家各取所需。
4. **提交前必跑本地检查**：
   ```bash
   npm run typecheck
   npx tsc -p tsconfig.web.json --noEmit
   npm test
   npm run build:web
   ```
   确保四项全部通过后再提 PR。
