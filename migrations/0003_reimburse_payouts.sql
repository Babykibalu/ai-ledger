-- 0003_reimburse_payouts.sql: 报销池（总账余额模式）到账记录表
-- 报销到账独立存放，不计入月/年收入，也不冲减月/年支出。

CREATE TABLE IF NOT EXISTS reimburse_payouts (
  id TEXT PRIMARY KEY,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'CNY',
  received_at TEXT NOT NULL,
  payment TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reimburse_payouts_received_at ON reimburse_payouts (received_at DESC);
