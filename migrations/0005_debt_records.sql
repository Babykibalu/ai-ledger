-- 0005_debt_records.sql: 独立借还 / AA 往来记录表
-- 借还往来不计入月/年消费与收入，按往来对象自动汇总「对方欠我 / 我欠对方 / 已结清」。

CREATE TABLE IF NOT EXISTS debt_records (
  id TEXT PRIMARY KEY,
  person TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('lend', 'repay', 'borrow', 'return')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'CNY',
  occurred_at TEXT NOT NULL,
  payment TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_debt_records_person ON debt_records (person, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_debt_records_occurred_at ON debt_records (occurred_at DESC);
