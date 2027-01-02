import { BarChart } from '@librechat/client';
import type { ItemUsage, UsagePeriod } from 'librechat-data-provider';
import { compact, exact } from '../format';
import { useLocalize } from '~/hooks';

type Props = {
  daily: Pick<ItemUsage['daily'][number], 'date' | 'uses'>[];
  days: number;
  locale: string;
  end?: number;
};

export function chartPeriod(period: UsagePeriod): { days: number; end?: number } {
  if ('days' in period) return period;
  const end = Date.parse(period.toTimestamp);
  const day = 86400000;
  return {
    end,
    days: Math.floor(end / day) - Math.floor(Date.parse(period.fromTimestamp) / day) + 1,
  };
}

export default function Daily({ daily, days, locale, end = Date.now() }: Props) {
  const localize = useLocalize();
  const label = localize('com_ui_item_daily');
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
  const short = new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const counts = new Map(daily.map(({ date, uses }) => [date, uses]));
  const dates = Array.from({ length: days }, (_, i) => new Date(end - (days - 1 - i) * 86400000));
  const values = dates.map((date) => counts.get(date.toISOString().slice(0, 10)) ?? 0);
  return (
    <div className="mt-5 min-w-0 pe-6">
      <h3 className="text-text-primary mb-2 text-xs font-medium">{label}</h3>
      <BarChart
        striped
        label={label}
        categories={dates.map((date) => full.format(date))}
        ticks={dates.map((date) => short.format(date))}
        series={[{ id: 'uses', label: localize('com_ui_item_uses'), values, tone: 'primary' }]}
        format={(value) => exact(value, locale)}
        axisFormat={(value) => compact(value, locale)}
        className="h-48"
      />
    </div>
  );
}
