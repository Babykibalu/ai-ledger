-- 0007_accounts_budgets.sql: 云端资产账户、双向转账目标账户与分类月预算（幂等、零破坏）

ALTER TABLE transactions ADD COLUMN to_account TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_transactions_payment ON transactions(payment);
CREATE INDEX IF NOT EXISTS idx_transactions_to_account ON transactions(to_account);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('ewallet','debit','credit','cash','investment')) DEFAULT 'debit',
  initial_balance_cents INTEGER NOT NULL DEFAULT 0,
  credit_limit_cents INTEGER NOT NULL DEFAULT 0,
  billing_day INTEGER,
  repayment_day INTEGER,
  icon TEXT NOT NULL DEFAULT '💳',
  color TEXT NOT NULL DEFAULT '#007AFF',
  include_in_net_worth INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO accounts (id, name, kind, icon, color, include_in_net_worth, sort_order) VALUES
  ('acc_wechat', '微信支付', 'ewallet', '💬', '#07C160', 1, 1),
  ('acc_alipay', '支付宝', 'ewallet', '💠', '#1677FF', 1, 2),
  ('acc_applepay', 'Apple Pay', 'debit', '', '#111827', 1, 3),
  ('acc_bank', '银行卡', 'debit', '💳', '#007AFF', 1, 4),
  ('acc_cash', '现金', 'cash', '💵', '#34C759', 1, 5);

CREATE TABLE IF NOT EXISTS category_budgets (
  category_id TEXT PRIMARY KEY,
  monthly_budget_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
