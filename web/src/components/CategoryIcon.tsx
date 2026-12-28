import type { ReactElement } from 'react';
import {
  Apple,
  ArrowLeftRight,
  BatteryCharging,
  Bike,
  BookOpen,
  Bot,
  Briefcase,
  Bus,
  CakeSlice,
  Car,
  CircleParking,
  Clapperboard,
  Cloud,
  Coffee,
  Coins,
  CreditCard,
  Croissant,
  CupSoda,
  Dumbbell,
  Fuel,
  Gamepad2,
  Gift,
  HandCoins,
  Handshake,
  HeartPulse,
  Home,
  Landmark,
  Laptop,
  Luggage,
  Music,
  Package,
  PawPrint,
  Pill,
  Plane,
  Repeat,
  RotateCcw,
  Shirt,
  ShoppingBag,
  ShoppingBasket,
  Shuffle,
  Sparkles,
  Stethoscope,
  TrainFront,
  TrendingUp,
  Tv,
  Utensils,
  Wallet,
  Wifi,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { getCategory } from '@shared/categories';
import type { TransactionDTO } from '@shared/types';
import { resolveTransactionIcon } from '../utils/icons';
import { useIconStyle } from '../utils/iconStyle';

export interface CategoryIconProps {
  categoryId?: string;
  color?: string;
  emoji?: string;
  tx?: Pick<TransactionDTO, 'type' | 'merchant' | 'subcategory' | 'remark'>;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_PRESETS = {
  xs: { box: 'size-6 rounded-lg', icon: 13, emoji: 'text-xs leading-none' },
  sm: { box: 'size-8 rounded-xl', icon: 16, emoji: 'text-sm leading-none' },
  md: { box: 'size-10 rounded-2xl', icon: 19, emoji: 'text-lg leading-none' },
  lg: { box: 'size-12 rounded-2xl', icon: 22, emoji: 'text-2xl leading-none' },
} as const;

const KEYWORD_VECTORS: ReadonlyArray<[RegExp, LucideIcon]> = [
  // 饮品与餐饮细分
  [/咖啡|瑞幸|luckin|星巴克|starbucks|manner|库迪|幸运咖|coffee/i, Coffee],
  [/奶茶|茶姬|喜茶|奈雪|蜜雪|茶百道|古茗|一点点|书亦|沪上阿姨|饮品/i, CupSoda],
  [/早餐|早饭|包子|豆浆|油条|面包|烘焙|吐司/i, Croissant],
  [/水果|果蔬|百果园|鲜丰/i, Apple],
  [/买菜|生鲜|盒马|叮咚|朴朴|山姆|菜市场/i, ShoppingBasket],
  [/零食|蛋糕|甜品|冰淇淋|雪糕|面包店/i, CakeSlice],
  [/外卖|饿了么|美团外卖|火锅|烧烤|烤肉|晚饭|晚餐|午饭|午餐|聚餐|饭店|餐厅|食堂|夜宵/i, Utensils],

  // 交通细分
  [/打车|滴滴|出租|网约车|快车|专车|顺风车|曹操|T3|高德打车/i, Car],
  [/大巴|客车|客运|长途车|汽车票|班车|公交|巴士/i, Bus],
  [/地铁|通勤|交通卡|乘车码|轨道交通|高铁|火车|动车|12306|铁路/i, TrainFront],
  [/机票|航空|航班|机场/i, Plane],
  [/电瓶车|电动车|驴充充|云易充|猛犸充电|铁塔换电|小绿人|闪开来电|充小斑/i, BatteryCharging],
  [/加油|中石化|中石油|油费|充电桩/i, Fuel],
  [/停车/i, CircleParking],
  [/单车|骑行|哈啰|青桔|共享单车/i, Bike],

  // 宠物细分
  [/宠物医院|宠物医疗|疫苗|绝育/i, Stethoscope],
  [/猫|猫粮|猫砂|猫罐|狗|狗粮|犬|宠物/i, PawPrint],

  // AI 与订阅
  [/ChatGPT|OpenAI|Claude|Gemini|Cursor|DeepSeek|AI\s*工具|AI\s*支出|API\s*充值|Copilot/i, Bot],
  [/iCloud|网盘|云存储|OneDrive|Google One/i, Cloud],
  [/爱奇艺|腾讯视频|优酷|B站|哔哩哔哩|芒果|Netflix|YouTube|视频会员/i, Tv],
  [/网易云|QQ音乐|Spotify|Apple Music|酷狗|音乐会员/i, Music],
  [/话费|流量|宽带|网费|中国移动|中国联通|中国电信/i, Wifi],

  // 娱乐、健康、居家、人情、购物
  [/电影|影院|演出|演唱会|门票/i, Clapperboard],
  [/游戏|Steam|Switch|PlayStation|王者|原神/i, Gamepad2],
  [/图书|书店|买书|微信读书|Kindle/i, BookOpen],
  [/旅游|酒店|民宿|景点/i, Luggage],
  [/健身|游泳|瑜伽|球馆|运动/i, Dumbbell],
  [/药|医院|挂号|体检|诊所|牙科/i, Pill],
  [/房租|房贷|物业/i, Home],
  [/水电|燃气|电费|水费/i, Zap],
  [/红包|礼金|份子|礼物|鲜花|花店/i, Gift],
  [/手机|电脑|耳机|数码|电器|键盘|鼠标|Apple Store/i, Laptop],
  [/衣服|衣物|服饰|鞋|包|羽绒服|卫衣|裤|裙|优衣库/i, Shirt],
  [/护肤|美妆|化妆品|面膜|口红/i, Sparkles],
  [/淘宝|京东|拼多多|超市|日用/i, ShoppingBag],
];

const CATEGORY_VECTORS: Readonly<Record<string, LucideIcon>> = {
  // 支出
  food: Utensils,
  transport: TrainFront,
  ai: Bot,
  clothing: Shirt,
  shopping: ShoppingBag,
  pet: PawPrint,
  sub: Repeat,
  housing: Home,
  entertainment: Gamepad2,
  medical: HeartPulse,
  social: Gift,
  other: Package,
  // 收入
  salary: Wallet,
  side_income: Briefcase,
  invest_income: TrendingUp,
  gift_income: Gift,
  reimburse: HandCoins,
  other_income: Sparkles,
  // 转账
  credit_repay: CreditCard,
  bank_transfer: ArrowLeftRight,
  wealth_transfer: Landmark,
  loan_transfer: Handshake,
  other_transfer: Shuffle,
};

function resolveVectorIcon(
  categoryId: string | undefined,
  tx: CategoryIconProps['tx'],
): LucideIcon {
  if (tx?.type === 'refund') return RotateCcw;
  if (tx && tx.type !== 'transfer') {
    const haystack = `${tx.subcategory || ''} ${tx.merchant || ''} ${tx.remark || ''}`;
    for (const [pattern, Icon] of KEYWORD_VECTORS) {
      if (pattern.test(haystack)) return Icon;
    }
  }
  if (categoryId && CATEGORY_VECTORS[categoryId]) {
    return CATEGORY_VECTORS[categoryId]!;
  }
  if (tx?.type === 'transfer') return ArrowLeftRight;
  if (tx?.type === 'income') return Coins;
  return Package;
}

export function CategoryIcon({
  categoryId,
  color,
  emoji,
  tx,
  size = 'md',
  className = '',
}: CategoryIconProps): ReactElement {
  const [iconStyle] = useIconStyle();
  const preset = SIZE_PRESETS[size];
  const def = categoryId ? getCategory(categoryId) : undefined;
  const accent = color || def?.color || '#64748B';

  const boxClass = `inline-flex shrink-0 items-center justify-center ${preset.box} ${className}`.trim();
  const boxStyle = {
    backgroundColor: `${accent}18`,
    border: `1px solid ${accent}26`,
  };

  if (iconStyle === 'emoji') {
    const fallbackEmoji = emoji || def?.icon || (tx?.type === 'income' ? '💰' : '📦');
    const symbol = tx ? resolveTransactionIcon(tx, fallbackEmoji) : fallbackEmoji;
    return (
      <span className={`${boxClass} ${preset.emoji}`} style={boxStyle} aria-hidden="true">
        {symbol}
      </span>
    );
  }

  const Icon = resolveVectorIcon(categoryId, tx);
  return (
    <span className={boxClass} style={boxStyle} aria-hidden="true">
      <Icon size={preset.icon} strokeWidth={2} style={{ color: accent }} />
    </span>
  );
}
