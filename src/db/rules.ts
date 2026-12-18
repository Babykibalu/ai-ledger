/**
 * merchant_rules：商户 → 分类的用户私有记忆。merchant_pattern 存归一化 key。
 */
import type { MerchantRuleDTO } from '../../shared/types';
import { normalizeMerchantKey } from '../ai/sanitize';
import { nowIso, sqliteToIso } from '../utils/time';

interface RuleRow {
  id: number;
  merchant_pattern: string;
  category: string;
  subcategory: string;
  hit_count: number;
  updated_at: string;
}

function rowToDTO(r: RuleRow): MerchantRuleDTO {
  return {
    id: r.id,
    merchantPattern: r.merchant_pattern,
    category: r.category,
    subcategory: r.subcategory,
    hitCount: r.hit_count,
    updatedAt: sqliteToIso(r.updated_at),
  };
}

export async function listRules(db: D1Database): Promise<MerchantRuleDTO[]> {
  const { results } = await db
    .prepare('SELECT * FROM merchant_rules ORDER BY hit_count DESC, updated_at DESC LIMIT 500')
    .all<RuleRow>();
  return results.map(rowToDTO);
}

/** 自动学习：同商户再次修正则覆盖分类并累加命中次数 */
export async function upsertRule(
  db: D1Database,
  merchant: string,
  category: string,
  subcategory: string,
): Promise<MerchantRuleDTO | null> {
  const pattern = normalizeMerchantKey(merchant);
  if (pattern.length < 2 || pattern === normalizeMerchantKey('未知商户')) return null;
  const row = await db
    .prepare(
      `INSERT INTO merchant_rules (merchant_pattern, category, subcategory, hit_count, updated_at)
       VALUES (?1, ?2, ?3, 1, ?4)
       ON CONFLICT(merchant_pattern) DO UPDATE SET
         category = excluded.category, subcategory = excluded.subcategory,
         hit_count = merchant_rules.hit_count + 1, updated_at = excluded.updated_at
       RETURNING *`,
    )
    .bind(pattern, category, subcategory, nowIso())
    .first<RuleRow>();
  return row ? rowToDTO(row) : null;
}

export async function bumpRuleHits(db: D1Database, ids: number[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  await db.batch(
    unique.map((id) => db.prepare('UPDATE merchant_rules SET hit_count = hit_count + 1 WHERE id = ?').bind(id)),
  );
}

export async function deleteRule(db: D1Database, id: number): Promise<boolean> {
  const res = await db.prepare('DELETE FROM merchant_rules WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
