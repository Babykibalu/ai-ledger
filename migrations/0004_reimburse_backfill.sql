-- 0004_reimburse_backfill.sql: 历史报销数据自动归集到独立报销池（幂等）
-- 1) 将备注/商户/子分类含「报销」（且非「不可报销/不能报销/不报销」）的历史支出补打可报销标记
UPDATE transactions
SET is_reimbursable = 1
WHERE type = 'expense'
  AND is_reimbursable = 0
  AND (remark LIKE '%报销%' OR merchant LIKE '%报销%' OR subcategory LIKE '%报销%')
  AND remark NOT LIKE '%不可报销%'
  AND remark NOT LIKE '%不能报销%'
  AND remark NOT LIKE '%不报销%'
  AND merchant NOT LIKE '%不可报销%'
  AND merchant NOT LIKE '%不能报销%'
  AND merchant NOT LIKE '%不报销%';

-- 2) 将旧版记在收入分类 reimburse（且非 AA 收款 / 闲置二手）的历史报销回款迁移至独立报销到账表
INSERT OR IGNORE INTO reimburse_payouts (id, amount_cents, currency, received_at, payment, remark, created_at, updated_at)
SELECT
  id,
  amount_cents,
  currency,
  occurred_at,
  payment,
  CASE
    WHEN TRIM(remark) != '' THEN remark
    WHEN TRIM(merchant) != '' THEN merchant
    ELSE '报销到账'
  END,
  created_at,
  updated_at
FROM transactions
WHERE type = 'income'
  AND category = 'reimburse'
  AND subcategory NOT IN ('AA 收款', '闲置二手');

DELETE FROM transactions
WHERE type = 'income'
  AND category = 'reimburse'
  AND subcategory NOT IN ('AA 收款', '闲置二手');
