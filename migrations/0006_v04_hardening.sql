-- 0006_v04_hardening.sql: 登录防爆破计数表与高频统计复合索引（幂等）

CREATE TABLE IF NOT EXISTS auth_attempts (
  ip TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_occurred_type_reimb
  ON transactions(occurred_at, type, is_reimbursable);
