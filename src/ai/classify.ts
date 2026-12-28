/**
 * 本地分类器：商户规则（用户私有记忆）优先，其次内置关键词字典。
 */
import type { MerchantRuleDTO } from '../../shared/types';
import { normalizeMerchantKey } from './sanitize';

type KeywordEntry = [category: string, subcategory: string, keywords: string[]];

/** 顺序即优先级：越具体越靠前 */
const KEYWORDS: KeywordEntry[] = [
  ['credit_repay', '其他还款', ['信用卡还款', '花呗还款', '白条还款', '还信用卡']],
  ['wealth_transfer', '余额宝', ['余额宝', '零钱通', '基金定投', '定期存款']],
  ['bank_transfer', '储蓄卡互转', ['银行卡互转', '提现', '零钱提现']],
  ['salary', '基本工资', ['工资', '薪水', '发薪', '奖金', '年终奖']],
  ['reimburse', '公司报销', ['报销到账', '报销收款', '收到报销', '报销款', '报销入账', '报销已打', '闲鱼收款', 'aa收款']],
  ['invest_income', '利息', ['理财收益', '基金收益', '利息收入', '分红']],
  ['pet', '宠物食品', ['猫粮', '狗粮', '猫罐头', '狗罐头', '冻干', '猫条', '宠物零食']],
  ['pet', '宠物医疗', ['宠物医院', '动物医院', '驱虫', '绝育', '猫疫苗', '狗疫苗']],
  ['pet', '宠物用品', ['猫砂', '猫爬架', '宠物', '狗绳', '猫抓板']],
  ['pet', '母婴用品', ['奶粉', '尿不湿', '纸尿裤', '母婴', '婴儿']],
  ['pet', '教育培训', ['学费', '培训', '课程', '补习', '网课']],
  ['ai', 'ChatGPT / OpenAI', ['chatgpt', 'openai', 'codex']],
  ['ai', 'Claude', ['claude', 'anthropic']],
  ['ai', 'Gemini', ['gemini', 'google ai']],
  ['ai', 'AI 编程工具', ['cursor', 'copilot', 'windsurf', 'trae']],
  ['ai', 'API 充值', ['deepseek', 'openrouter', 'api充值', 'api 充值', '硅基流动', 'token']],
  ['ai', '其他 AI', ['midjourney', 'perplexity', 'ai支出', 'ai 支出', 'ai工具', 'ai 工具']],
  ['sub', '视频会员', ['爱奇艺', '腾讯视频', '优酷', '芒果tv', '大会员', '哔哩哔哩', 'bilibili', 'netflix', '奈飞', 'disney', 'youtube']],
  ['sub', '音乐会员', ['qq音乐', '网易云音乐', '网易云', 'spotify', 'apple music', '酷狗', '酷我']],
  ['sub', '云存储', ['icloud', '百度网盘', '阿里云盘', '云盘', '网盘']],
  ['sub', '话费网费', ['话费', '流量', '宽带', '中国移动', '中国联通', '中国电信']],
  ['sub', '软件订阅', ['app store', 'apple.com', '订阅', '连续包月', '自动续费', '会员']],
  ['transport', '打车', ['滴滴', '打车', '出租车', '的士', '网约车', '曹操出行', 't3出行', '花小猪', '高德打车', 'uber']],
  ['transport', '地铁', ['地铁', '轨道交通']],
  ['transport', '大巴客车', ['大巴', '客车', '长途车', '汽车票', '客运', '城际大巴', '机场大巴', '班车', '旅游大巴']],
  ['transport', '公交', ['公交', '巴士']],
  ['transport', '通勤', ['通勤', '一卡通', '乘车码', '交通卡']],
  ['transport', '电瓶车充电', ['电瓶车充电', '电动车充电', '电瓶车', '电动车', '驴充充', '云易充', '猛犸充电', '铁塔换电', '小绿人', '闪开来电', '充小斑', '电车充电']],
  ['transport', '加油', ['加油', '中石化', '中石油', '壳牌', '油费', '充电桩']],
  ['transport', '停车', ['停车']],
  ['transport', '火车高铁', ['12306', '高铁', '火车', '动车', '铁路']],
  ['transport', '机票', ['机票', '航空', '航班']],
  ['transport', '共享单车', ['单车', '哈啰', '青桔', '共享电单车']],
  ['food', '外卖', ['美团外卖', '饿了么', '外卖']],
  ['food', '咖啡奶茶', ['星巴克', 'starbucks', '瑞幸', 'luckin', '咖啡', '奶茶', '喜茶', '蜜雪', '茶百道', '霸王茶姬', '古茗', '奈雪', 'manner', '库迪', '沪上阿姨', '茶颜']],
  ['food', '买菜', ['买菜', '盒马', '叮咚', '朴朴', '菜市场', '生鲜', '蔬菜']],
  ['food', '水果零食', ['水果', '零食', '罗森', '全家', '7-11', '711', '便利蜂', '良品铺子', '三只松鼠']],
  ['food', '早餐', ['早餐', '早饭', '包子', '豆浆', '煎饼']],
  ['food', '聚餐', ['聚餐', '火锅', '烧烤', '海底捞', '请吃饭', '吃饭', '大餐']],
  ['food', '午餐', ['午餐', '午饭']],
  ['food', '晚餐', ['晚餐', '晚饭', '夜宵']],
  ['food', '', ['麦当劳', '肯德基', 'kfc', '必胜客', '汉堡', '米线', '面馆', '拉面', '食堂', '餐厅', '饭店', '小吃', '快餐', '餐饮', '饭']],
  ['clothing', '上衣外套', ['优衣库', 'uniqlo', 'zara', 'h&m', '衣服', '衣物', '外套', '羽绒服', '卫衣', '衬衫', 't恤', '毛衣']],
  ['clothing', '裤子裙装', ['裤子', '牛仔裤', '裙子', '连衣裙']],
  ['clothing', '鞋靴', ['鞋', '球鞋', '运动鞋', 'nike', 'adidas', '耐克', '阿迪']],
  ['clothing', '箱包配饰', ['包包', '双肩包', '帽子', '围巾', '皮带']],
  ['shopping', '网购', ['淘宝', '天猫', '京东', '拼多多', '抖音商城', '唯品会']],
  ['shopping', '数码电器', ['apple store', '小米', '华为', '数码', '耳机', '手机', '电脑', '充电器']],
  ['shopping', '美妆护肤', ['丝芙兰', '屈臣氏', '口红', '面膜', '护肤', '化妆品']],
  ['shopping', '家居家电', ['宜家', 'ikea', '家电', '家具']],
  ['shopping', '日用品', ['超市', '沃尔玛', '永辉', '家乐福', '山姆', '日用', '纸巾', '洗发水', '牙膏', '便利店']],
  ['housing', '房租房贷', ['房租', '房贷', '租金']],
  ['housing', '水电燃气', ['电费', '水费', '燃气', '国家电网', '煤气']],
  ['housing', '物业', ['物业']],
  ['housing', '维修', ['维修', '修理']],
  ['housing', '家政', ['家政', '保洁']],
  ['medical', '挂号看病', ['医院', '挂号', '诊所', '门诊']],
  ['medical', '药品', ['药房', '药店', '大药房', '买药', '药品']],
  ['medical', '体检', ['体检']],
  ['medical', '健身', ['健身', '超级猩猩', 'keep', '乐刻', '瑜伽']],
  ['medical', '保健', ['保健', '维生素']],
  ['entertainment', '电影演出', ['电影', '猫眼', '淘票票', '影城', '影院', '演唱会', '演出', '话剧']],
  ['entertainment', '游戏', ['steam', '游戏', '王者荣耀', '原神', '任天堂', 'switch', 'playstation', '充值点券']],
  ['entertainment', '旅游', ['酒店', '携程', '飞猪', '门票', '景区', '民宿', '旅游']],
  ['entertainment', 'KTV 运动', ['ktv', '羽毛球', '篮球', '游泳', '台球', '滑雪']],
  ['entertainment', '图书', ['书店', '图书', '当当', 'kindle', '买书']],
  ['social', '红包', ['红包']],
  ['social', '礼物', ['礼物', '鲜花', '花店']],
  ['social', '请客', ['请客']],
  ['social', '孝敬长辈', ['爸妈', '父母', '孝敬', '给妈', '给爸']],
  ['social', '捐赠', ['捐款', '捐赠', '公益']],
];

export interface CategoryGuess {
  category: string;
  subcategory: string;
  confidence: number;
  ruleId?: number;
}

/** 命中最长的商户规则（规则 pattern 为归一化 key，商户 key 包含之即命中） */
export function findMatchingRule(merchant: string, rules: MerchantRuleDTO[]): MerchantRuleDTO | undefined {
  const key = normalizeMerchantKey(merchant);
  if (!key) return undefined;
  let best: MerchantRuleDTO | undefined;
  let bestLen = 0;
  for (const r of rules) {
    const p = normalizeMerchantKey(r.merchantPattern);
    if (!p) continue;
    if ((key === p || (p.length >= 2 && key.includes(p))) && p.length > bestLen) {
      best = r;
      bestLen = p.length;
    }
  }
  return best;
}

function mealByHour(occurredAt: string): string {
  const h = Number(occurredAt.slice(11, 13));
  if (!Number.isFinite(h)) return '午餐';
  if (h >= 4 && h < 10) return '早餐';
  if (h >= 10 && h < 16) return '午餐';
  return '晚餐';
}

function matchKeywords(text: string, occurredAt: string): { category: string; subcategory: string } | undefined {
  const t = text.normalize('NFKC').toLowerCase();
  for (const [category, sub, kws] of KEYWORDS) {
    if (kws.some((k) => t.includes(k))) {
      return { category, subcategory: sub || (category === 'food' ? mealByHour(occurredAt) : '') };
    }
  }
  return undefined;
}

/** 规则 0.95 → 商户关键词 0.85 → 全文关键词 0.7 → 未分类 0.4 */
export function guessCategory(merchant: string, fullText: string, occurredAt: string, rules: MerchantRuleDTO[]): CategoryGuess {
  const rule = findMatchingRule(merchant, rules);
  if (rule) return { category: rule.category, subcategory: rule.subcategory, confidence: 0.95, ruleId: rule.id };
  const byMerchant = matchKeywords(merchant, occurredAt);
  if (byMerchant) return { ...byMerchant, confidence: 0.85 };
  const byText = matchKeywords(fullText, occurredAt);
  if (byText) return { ...byText, confidence: 0.7 };
  return { category: 'other', subcategory: '未分类', confidence: 0.4 };
}
