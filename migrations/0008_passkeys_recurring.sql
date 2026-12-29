-- 0008_passkeys_recurring.sql: WebAuthn 通行密钥与固定周期/分期账单规则表（幂等）

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id TEXT PRIMARY KEY,
  public_key_jwk TEXT NOT NULL,
  algorithm INTEGER NOT NULL DEFAULT -7,
  counter INTEGER NOT NULL DEFAULT 0,
  device_name TEXT NOT NULL DEFAULT '生物识别设备',
  transports TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  challenge TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('register','login')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_expires_at
  ON webauthn_challenges(expires_at);

CREATE TABLE IF NOT EXISTS recurring_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('expense','income','transfer')) DEFAULT 'expense',
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL DEFAULT '',
  merchant TEXT NOT NULL,
  payment TEXT NOT NULL DEFAULT '微信支付',
  to_account TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  is_reimbursable INTEGER NOT NULL DEFAULT 0,
  frequency TEXT NOT NULL CHECK(frequency IN ('monthly','weekly','yearly')) DEFAULT 'monthly',
  day_of_month INTEGER NOT NULL DEFAULT 1,
  day_of_week INTEGER NOT NULL DEFAULT 1,
  month_of_year INTEGER NOT NULL DEFAULT 1,
  next_run_date TEXT NOT NULL,
  remaining_installments INTEGER,
  total_installments INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  last_run_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_recurring_rules_due
  ON recurring_rules(active, next_run_date);
