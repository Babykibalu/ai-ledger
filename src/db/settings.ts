/**
 * settings KV（value 为 JSON 字符串）。DTO 字段 ↔ DB key 映射集中在这里，便于扩展新设置项。
 */
import type { AIProviderId, AppSettings, CustomCategory, ThemeId, UpdateSettingsInput } from '../../shared/types';
import { DEFAULT_CATEGORIES } from '../../shared/categories';
import { HttpError } from '../utils/http';
import { nowIso } from '../utils/time';

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'apple',
  monthlyBudgetCents: 400000,
  currency: 'CNY',
  aiProvider: 'auto',
  customCategories: [],
};

const KEY_MAP: Record<keyof AppSettings, string> = {
  theme: 'theme',
  monthlyBudgetCents: 'monthly_budget_cents',
  currency: 'currency',
  aiProvider: 'ai_provider',
  customCategories: 'custom_categories',
};

const THEMES: readonly ThemeId[] = ['apple', 'fintech', 'cream'];
const PROVIDERS: readonly AIProviderId[] = ['auto', 'gemini', 'openai', 'fallback'];

export async function getSettings(db: D1Database): Promise<AppSettings> {
  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const map = new Map(results.map((r) => [r.key, r.value]));
  const out: AppSettings = { ...DEFAULT_SETTINGS, customCategories: [] };
  for (const [field, key] of Object.entries(KEY_MAP) as Array<[keyof AppSettings, string]>) {
    const raw = map.get(key);
    if (raw === undefined) continue;
    try {
      const v = JSON.parse(raw) as unknown;
      const checked = validateField(field, v, false);
      if (checked !== undefined) (out as unknown as Record<string, unknown>)[field] = checked;
    } catch {
      /* 损坏值忽略，使用默认 */
    }
  }
  return out;
}

function fail(strict: boolean, msg: string): undefined {
  if (strict) throw new HttpError(400, msg, 'INVALID_SETTINGS');
  return undefined;
}

function validateCustomCategories(v: unknown, strict: boolean): CustomCategory[] | undefined {
  if (!Array.isArray(v)) return fail(strict, 'customCategories 必须是数组');
  if (v.length > 50) return fail(strict, '自定义分类最多 50 个');
  const builtin = new Set(DEFAULT_CATEGORIES.map((c) => c.id));
  const seen = new Set<string>();
  const out: CustomCategory[] = [];
  for (const it of v) {
    if (!it || typeof it !== 'object') return fail(strict, '自定义分类格式错误');
    const o = it as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id) || !name) return fail(strict, '自定义分类需要合法 id（字母数字_-）与名称');
    if (builtin.has(id) || seen.has(id)) return fail(strict, `分类 id 重复：${id}`);
    seen.add(id);
    let kind: CustomCategory['kind'];
    if (o.kind !== undefined && o.kind !== null && o.kind !== '') {
      if (o.kind !== 'expense' && o.kind !== 'income' && o.kind !== 'transfer') {
        return fail(strict, '自定义分类 kind 只能是 expense/income/transfer');
      }
      kind = o.kind;
    }
    out.push({
      id,
      name: name.slice(0, 20),
      icon: typeof o.icon === 'string' ? o.icon.slice(0, 8) : '🏷️',
      color: typeof o.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(o.color) ? o.color : '#8E8E93',
      subcategories: Array.isArray(o.subcategories)
        ? o.subcategories.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim().slice(0, 20)).slice(0, 30)
        : [],
      ...(kind ? { kind } : {}),
    });
  }
  return out;
}

function validateField(field: keyof AppSettings, v: unknown, strict: boolean): unknown {
  switch (field) {
    case 'theme':
      return THEMES.includes(v as ThemeId) ? v : fail(strict, `theme 只能是 ${THEMES.join('/')}`);
    case 'monthlyBudgetCents':
      return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000_000_00
        ? v
        : fail(strict, 'monthlyBudgetCents 必须是非负整数（分）');
    case 'currency':
      return typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? v : fail(strict, 'currency 必须是 3 位大写货币代码');
    case 'aiProvider':
      return PROVIDERS.includes(v as AIProviderId) ? v : fail(strict, `aiProvider 只能是 ${PROVIDERS.join('/')}`);
    case 'customCategories':
      return validateCustomCategories(v, strict);
  }
}

export async function updateSettings(db: D1Database, input: UpdateSettingsInput): Promise<AppSettings> {
  const stmts: D1PreparedStatement[] = [];
  const now = nowIso();
  for (const [field, key] of Object.entries(KEY_MAP) as Array<[keyof AppSettings, string]>) {
    const v = (input as Record<string, unknown>)[field];
    if (v === undefined) continue;
    const checked = validateField(field, v, true);
    stmts.push(
      db
        .prepare(
          'INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        )
        .bind(key, JSON.stringify(checked), now),
    );
  }
  if (stmts.length) await db.batch(stmts);
  return getSettings(db);
}
