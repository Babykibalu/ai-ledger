-- 0002: 支持可报销标记与报销结清状态
ALTER TABLE transactions ADD COLUMN is_reimbursable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN reimburse_settled INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_transactions_reimbursable ON transactions(is_reimbursable, reimburse_settled);
