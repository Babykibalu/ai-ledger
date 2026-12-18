-- 0001_init: AI Ledger core schema

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  type TEXT NOT NULL CHECK(type IN ('expense','income','transfer','refund')),
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL DEFAULT '',
  merchant TEXT NOT NULL,
  payment TEXT NOT NULL DEFAULT '微信支付',
  occurred_at TEXT NOT NULL,
  remark TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'shortcut_ocr',
  confidence REAL NOT NULL DEFAULT 1.0,
  needs_review INTEGER NOT NULL DEFAULT 0,
  is_aa INTEGER NOT NULL DEFAULT 0,
  aa_settled INTEGER NOT NULL DEFAULT 0,
  dedup_key TEXT UNIQUE,
  raw_summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_occurred_at ON transactions(occurred_at);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category);
CREATE INDEX IF NOT EXISTS idx_transactions_needs_review ON transactions(needs_review);

CREATE TABLE IF NOT EXISTS merchant_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_pattern TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL DEFAULT '',
  hit_count INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO settings (key, value) VALUES ('theme', '"apple"');
INSERT OR IGNORE INTO settings (key, value) VALUES ('monthly_budget_cents', '400000');
INSERT OR IGNORE INTO settings (key, value) VALUES ('currency', '"CNY"');
INSERT OR IGNORE INTO settings (key, value) VALUES ('ai_provider', '"auto"');
INSERT OR IGNORE INTO settings (key, value) VALUES ('custom_categories', '[]');

CREATE TABLE IF NOT EXISTS ai_usage_daily (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
