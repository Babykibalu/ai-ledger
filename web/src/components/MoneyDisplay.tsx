import { centsToYuan } from '../utils/format';

/**
 * 金融级分体金额排版：币种符号微缩、整数主干突出、小数部分轻柔降权。
 */
export function MoneyDisplay({
  cents,
  currency = 'CNY',
  prefix = '',
  className = '',
  decimalClassName = 'text-[0.62em] font-medium opacity-65',
}: {
  cents: number;
  currency?: string;
  prefix?: string;
  className?: string;
  decimalClassName?: string;
}) {
  const [whole, fraction] = centsToYuan(Math.abs(cents)).split('.') as [string, string];
  const symbol = new Intl.NumberFormat('zh-CN', { style: 'currency', currency })
    .formatToParts(0).find(part => part.type === 'currency')?.value ?? currency;
  const sign = prefix || (cents < 0 ? '−' : '');

  return <span className={'num-display inline-flex items-baseline ' + className}>
    {sign && <span className="mr-0.5 text-[0.78em] font-medium opacity-80">{sign}</span>}
    <span className="mr-0.5 text-[0.62em] font-medium opacity-75">{symbol}</span>
    <span>{Number(whole).toLocaleString('zh-CN')}</span>
    <span className={decimalClassName}>.{fraction}</span>
  </span>;
}

export default MoneyDisplay;
