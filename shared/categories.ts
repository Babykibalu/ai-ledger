/** 默认分类定义（前后端共用）。按支出 / 收入 / 转账区分，退款冲销支出类目。 */
import type { TransactionType } from './types';

export interface CategoryDef {
  id: string;
  name: string;
  icon: string;
  color: string;
  subcategories: readonly string[];
  /** 适用交易类型；省略时按支出/退款处理 */
  kind?: 'expense' | 'income' | 'transfer';
}

export const EXPENSE_CATEGORIES: readonly CategoryDef[] = [
  { id: 'food', name: '餐饮美食', icon: '🍜', color: '#FF9500', kind: 'expense', subcategories: ['早餐', '午餐', '晚餐', '外卖', '咖啡奶茶', '水果零食', '买菜', '聚餐'] },
  { id: 'transport', name: '交通出行', icon: '🚇', color: '#007AFF', kind: 'expense', subcategories: ['通勤', '地铁', '公交', '大巴客车', '打车', '共享单车', '电瓶车充电', '加油', '停车', '火车高铁', '机票'] },
  { id: 'ai', name: 'AI 支出', icon: '🤖', color: '#6366F1', kind: 'expense', subcategories: ['ChatGPT / OpenAI', 'Claude', 'Gemini', 'API 充值', 'AI 编程工具', '其他 AI'] },
  { id: 'clothing', name: '衣物服饰', icon: '👕', color: '#EC4899', kind: 'expense', subcategories: ['上衣外套', '裤子裙装', '鞋靴', '箱包配饰', '内衣家居服', '洗护干洗'] },
  { id: 'shopping', name: '购物日用', icon: '🛍️', color: '#FF2D55', kind: 'expense', subcategories: ['日用品', '数码电器', '美妆护肤', '家居家电', '网购'] },
  { id: 'pet', name: '宠物养育', icon: '🐾', color: '#A2845E', kind: 'expense', subcategories: ['宠物食品', '宠物医疗', '宠物用品', '母婴用品', '教育培训'] },
  { id: 'sub', name: '订阅服务', icon: '🔁', color: '#5856D6', kind: 'expense', subcategories: ['视频会员', '音乐会员', '云存储', '软件订阅', '话费网费'] },
  { id: 'housing', name: '居家生活', icon: '🏠', color: '#34C759', kind: 'expense', subcategories: ['房租房贷', '水电燃气', '物业', '维修', '家政'] },
  { id: 'entertainment', name: '休闲娱乐', icon: '🎮', color: '#AF52DE', kind: 'expense', subcategories: ['电影演出', '游戏', '旅游', 'KTV 运动', '图书'] },
  { id: 'medical', name: '医疗健康', icon: '💊', color: '#FF3B30', kind: 'expense', subcategories: ['挂号看病', '药品', '体检', '健身', '保健'] },
  { id: 'social', name: '人情往来', icon: '🧧', color: '#FF6482', kind: 'expense', subcategories: ['红包', '礼物', '请客', '孝敬长辈', '捐赠'] },
  { id: 'other', name: '其他/待认领', icon: '📦', color: '#8E8E93', kind: 'expense', subcategories: ['未分类', '手续费', '其他'] },
] as const;

export const INCOME_CATEGORIES: readonly CategoryDef[] = [
  { id: 'salary', name: '工资薪金', icon: '💰', color: '#10B981', kind: 'income', subcategories: ['基本工资', '绩效奖金', '年终奖', '加班补贴'] },
  { id: 'side_income', name: '兼职副业', icon: '💼', color: '#06B6D4', kind: 'income', subcategories: ['外包接单', '自媒体', '稿费', '咨询费'] },
  { id: 'invest_income', name: '理财收益', icon: '📈', color: '#F59E0B', kind: 'income', subcategories: ['利息', '基金股票', '余额宝收益', '分红'] },
  { id: 'gift_income', name: '红包礼金', icon: '🧧', color: '#EF4444', kind: 'income', subcategories: ['微信红包', '生日礼金', '家人转账'] },
  { id: 'reimburse', name: '报销收款', icon: '🤝', color: '#3B82F6', kind: 'income', subcategories: ['公司报销', 'AA 收款', '闲置二手'] },
  { id: 'other_income', name: '其他收入', icon: '✨', color: '#8B5CF6', kind: 'income', subcategories: ['返现', '补贴', '其他'] },
] as const;

export const TRANSFER_CATEGORIES: readonly CategoryDef[] = [
  { id: 'credit_repay', name: '信用卡还款', icon: '💳', color: '#64748B', kind: 'transfer', subcategories: ['招行还款', '工行还款', '花呗白条', '其他还款'] },
  { id: 'bank_transfer', name: '银行卡互转', icon: '🔄', color: '#0EA5E9', kind: 'transfer', subcategories: ['储蓄卡互转', '微信提现', '支付宝提现'] },
  { id: 'wealth_transfer', name: '理财存取', icon: '🏦', color: '#14B8A6', kind: 'transfer', subcategories: ['余额宝', '零钱通', '基金定投', '定期存款'] },
  { id: 'loan_transfer', name: '借还往来', icon: '🤝', color: '#F97316', kind: 'transfer', subcategories: ['借出', '归还借款', '垫付'] },
  { id: 'other_transfer', name: '其他划转', icon: '🔀', color: '#94A3B8', kind: 'transfer', subcategories: ['内部划转', '其他'] },
] as const;

export const DEFAULT_CATEGORIES: readonly CategoryDef[] = [
  ...EXPENSE_CATEGORIES,
  ...INCOME_CATEGORIES,
  ...TRANSFER_CATEGORIES,
] as const;

export const DEFAULT_CATEGORY_ID = 'other';

export function getCategoriesForType(
  type: TransactionType,
  extra: readonly CategoryDef[] = [],
): readonly CategoryDef[] {
  if (type === 'income') {
    return [...INCOME_CATEGORIES, ...extra.filter((c) => c.kind === 'income')];
  }
  if (type === 'transfer') {
    return [...TRANSFER_CATEGORIES, ...extra.filter((c) => c.kind === 'transfer')];
  }
  return [...EXPENSE_CATEGORIES, ...extra.filter((c) => !c.kind || c.kind === 'expense')];
}

export function getDefaultCategoryForType(type: TransactionType): string {
  if (type === 'income') return 'salary';
  if (type === 'transfer') return 'credit_repay';
  if (type === 'refund') return 'shopping';
  return 'food';
}

export function getCategory(id: string, extra: readonly CategoryDef[] = []): CategoryDef | undefined {
  return DEFAULT_CATEGORIES.find((c) => c.id === id) ?? extra.find((c) => c.id === id);
}

export function findCategoryByName(name: string, extra: readonly CategoryDef[] = []): CategoryDef | undefined {
  const n = name.trim();
  return [...DEFAULT_CATEGORIES, ...extra].find((c) => c.name === n || c.id === n);
}

const FALLBACK_CATEGORY: CategoryDef =
  EXPENSE_CATEGORIES.find((c) => c.id === DEFAULT_CATEGORY_ID) ??
  (EXPENSE_CATEGORIES[EXPENSE_CATEGORIES.length - 1] as CategoryDef);

/** 未知 id 回落到「其他/待认领」 */
export function resolveCategory(idOrName: string, extra: readonly CategoryDef[] = []): CategoryDef {
  return (
    getCategory(idOrName, extra) ??
    findCategoryByName(idOrName, extra) ??
    FALLBACK_CATEGORY
  );
}

export function isValidCategoryId(id: string, extra: readonly CategoryDef[] = []): boolean {
  return getCategory(id, extra) !== undefined;
}

export function getSubcategories(id: string, extra: readonly CategoryDef[] = []): readonly string[] {
  return getCategory(id, extra)?.subcategories ?? [];
}
