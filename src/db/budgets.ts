/**
 * category_budgets 表数据访问层及当月分类预算进度核算。
 */
import { isValidCategoryId } from '../../shared/categories';
import type {
  CategoryBreakdownItem,
  CategoryBudgetDTO,
  CategoryBudgetProgress,
  CustomCategory,
} from '../../shared/types';
import { MAX_AMOUNT_CENTS } from '../ai/normalize';
import { HttpError } from '../utils/http';
import { nowIso, sqliteToIso } from '../utils/time';

export interface CategoryBudgetRow {
  category_id: string;
  monthly_budget_cents: number;
  updated_at: string;
}

export function budgetRowToDTO(r: CategoryBudgetRow): CategoryBudgetDTO {
  return {
    categoryId: r.category_id,
    monthlyBudgetCents: Number(r.monthly_budget_cents ?? 0),
    updatedAt: sqliteToIso(r.updated_at),
  };
}

export async function listCategoryBudgets(db: D1Database): Promise<CategoryBudgetDTO[]> {
  const { results } = await db
    .prepare('SELECT category_id, monthly_budget_cents, updated_at FROM category_budgets ORDER BY monthly_budget_cents DESC, category_id ASC')
    .all<CategoryBudgetRow>();
  return results.map(budgetRowToDTO);
}

export async function upsertCategoryBudget(
  db: D1Database,
  categoryId: string,
  monthlyBudgetCents: unknown,
  customCategories: readonly CustomCategory[] = [],
): Promise<CategoryBudgetDTO> {
  const id = categoryId.trim();
  if (!id || !isValidCategoryId(id, customCategories)) {
    throw new HttpError(400, `未知分类：${categoryId}`, 'INVALID_CATEGORY');
  }
  if (
    typeof monthlyBudgetCents !== 'number' ||
    !Number.isInteger(monthlyBudgetCents) ||
    monthlyBudgetCents < 0 ||
    monthlyBudgetCents > MAX_AMOUNT_CENTS
  ) {
    throw new HttpError(400, 'monthlyBudgetCents 必须是非负整数（分）', 'INVALID_BUDGET');
  }
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO category_budgets (category_id, monthly_budget_cents, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(category_id) DO UPDATE SET
         monthly_budget_cents = excluded.monthly_budget_cents,
         updated_at = excluded.updated_at
       RETURNING category_id, monthly_budget_cents, updated_at`,
    )
    .bind(id, monthlyBudgetCents, now)
    .first<CategoryBudgetRow>();
  if (!row) throw new Error('分类预算保存失败');
  return budgetRowToDTO(row);
}

export async function deleteCategoryBudget(db: D1Database, categoryId: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM category_budgets WHERE category_id = ?').bind(categoryId.trim()).run();
  return (res.meta.changes ?? 0) > 0;
}

/** 根据同口径当月分类支出（自动跟随 excludeReimbursable）计算分类预算进度 */
export function computeCategoryBudgetProgress(
  budgets: readonly CategoryBudgetDTO[],
  categories: readonly CategoryBreakdownItem[],
): CategoryBudgetProgress[] {
  const spentMap = new Map<string, number>();
  for (const c of categories) {
    spentMap.set(c.category, c.amountCents);
  }
  return budgets
    .filter((b) => b.monthlyBudgetCents > 0)
    .map((b) => {
      const spentCents = spentMap.get(b.categoryId) ?? 0;
      const ratio = Math.round((spentCents / b.monthlyBudgetCents) * 10000) / 10000;
      return {
        categoryId: b.categoryId,
        monthlyBudgetCents: b.monthlyBudgetCents,
        spentCents,
        ratio,
        overBudget: spentCents > b.monthlyBudgetCents,
      };
    })
    .sort((a, b) => {
      if (b.ratio !== a.ratio) return b.ratio - a.ratio;
      return b.spentCents - a.spentCents;
    });
}
