import type { TransactionDTO } from '@shared/types';

const KEYWORD_ICONS: ReadonlyArray<[RegExp, string]> = [
  // 饮品与餐饮细分
  [/咖啡|瑞幸|luckin|星巴克|starbucks|manner|库迪|幸运咖|coffee/i, '☕'],
  [/奶茶|茶姬|喜茶|奈雪|蜜雪|茶百道|古茗|一点点|书亦|沪上阿姨|饮品/i, '🧋'],
  [/早餐|早饭|包子|豆浆|油条|面包|烘焙|吐司/i, '🥐'],
  [/外卖|饿了么|美团外卖/i, '🥡'],
  [/水果|果蔬|百果园|鲜丰/i, '🍓'],
  [/买菜|生鲜|盒马|叮咚|朴朴|山姆|菜市场/i, '🥬'],
  [/零食|蛋糕|甜品|冰淇淋|雪糕|面包店/i, '🍰'],
  [/火锅|烧烤|烤肉|晚饭|晚餐|午饭|午餐|聚餐|饭店|餐厅|食堂|夜宵/i, '🍽️'],

  // 交通细分
  [/打车|滴滴|出租|网约车|快车|专车|顺风车|曹操|T3|高德打车/i, '🚕'],
  [/大巴|客车|客运|长途车|汽车票|班车|公交|巴士/i, '🚌'],
  [/地铁|通勤|交通卡|乘车码|轨道交通/i, '🚇'],
  [/高铁|火车|动车|12306|铁路/i, '🚄'],
  [/机票|航空|航班|机场/i, '✈️'],
  [/电瓶车|电动车|驴充充|云易充|猛犸充电|铁塔换电|小绿人|闪开来电|充小斑/i, '🔋'],
  [/加油|中石化|中石油|油费|充电桩/i, '⛽'],
  [/停车/i, '🅿️'],
  [/单车|骑行|哈啰|青桔|共享单车/i, '🚲'],

  // 宠物细分
  [/猫|猫粮|猫砂|猫罐/i, '🐱'],
  [/狗|狗粮|犬/i, '🐶'],
  [/宠物医院|宠物医疗|疫苗|绝育/i, '🩺'],

  // 订阅与数字服务
  [/iCloud|网盘|云存储|OneDrive|Google One/i, '☁️'],
  [/ChatGPT|OpenAI|Claude|Gemini|Cursor|DeepSeek|AI\s*工具|AI\s*支出|API\s*充值|Copilot/i, '🤖'],
  [/爱奇艺|腾讯视频|优酷|B站|哔哩哔哩|芒果|Netflix|YouTube|视频会员/i, '📺'],
  [/网易云|QQ音乐|Spotify|Apple Music|酷狗|音乐会员/i, '🎵'],
  [/话费|流量|宽带|网费|中国移动|中国联通|中国电信/i, '📶'],

  // 娱乐、健康、居家、人情、购物
  [/电影|影院|演出|演唱会|门票/i, '🎬'],
  [/游戏|Steam|Switch|PlayStation|王者|原神/i, '🎮'],
  [/图书|书店|买书|微信读书|Kindle/i, '📚'],
  [/旅游|酒店|民宿|景点/i, '🧳'],
  [/健身|游泳|瑜伽|球馆|运动/i, '🏋️'],
  [/药|医院|挂号|体检|诊所|牙科/i, '💊'],
  [/房租|房贷|物业/i, '🏠'],
  [/水电|燃气|电费|水费/i, '💡'],
  [/红包|礼金|份子/i, '🧧'],
  [/礼物|鲜花|花店/i, '🎁'],
  [/手机|电脑|耳机|数码|电器|键盘|鼠标|Apple Store/i, '💻'],
  [/衣服|衣物|服饰|鞋|包|羽绒服|卫衣|裤|裙|优衣库/i, '👕'],
  [/护肤|美妆|化妆品|面膜|口红/i, '💄'],
  [/淘宝|京东|拼多多|超市|日用/i, '🛍️'],
];

/**
 * 优先按交易类型与「二级分类 + 商户 + 备注」关键词匹配精准图标，
 * 未命中时回退至大类默认图标。
 */
export function resolveTransactionIcon(
  tx: Pick<TransactionDTO, 'type' | 'merchant' | 'subcategory' | 'remark'>,
  fallbackIcon: string,
): string {
  if (tx.type === 'refund') return '↩️';
  if (tx.type === 'transfer') return fallbackIcon || '🔄';

  const haystack = `${tx.subcategory || ''} ${tx.merchant || ''} ${tx.remark || ''}`;
  for (const [pattern, icon] of KEYWORD_ICONS) {
    if (pattern.test(haystack)) return icon;
  }

  return fallbackIcon || (tx.type === 'income' ? '💰' : '📦');
}
