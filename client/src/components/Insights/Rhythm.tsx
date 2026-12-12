import { useMemo } from 'react';
import { Heatmap } from '@librechat/client';
import type { TInsightsResponse } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import Card, { Quiet } from './Card';
import { exact } from './format';

/** When in the week people send messages, in the viewer's time zone. */
export default function Rhythm({
  data,
  locale,
  dense = false,
}: {
  data: TInsightsResponse;
  locale: string;
  dense?: boolean;
}) {
  const localize = useLocalize();
  const labels = useMemo(() => {
    const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' });
    const hour = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    return {
      label: localize('com_insights_rhythm'),
      /** 2023-01-01 was a Sunday, so day n of that week is weekday n. */
      days: Array.from({ length: 7 }, (_, day) => weekday.format(new Date(2023, 0, 1 + day))),
      hour: (value: number) => hour.format(new Date(2023, 0, 1, value)),
      tick: (value: number) => String(value).padStart(2, '0'),
      cell: (day: string, time: string, count: string) =>
        localize('com_insights_rhythm_cell', { day, time, messages: count }),
      less: localize('com_insights_less'),
      more: localize('com_insights_more'),
    };
  }, [locale, localize]);
  const empty = data.heatmap.every((row) => row.every((value) => value === 0));

  return (
    <Card
      title={localize('com_insights_rhythm')}
      description={localize('com_insights_rhythm_definition')}
    >
      {empty ? (
        <Quiet>{localize('com_insights_empty_period')}</Quiet>
      ) : (
        <Heatmap
          values={data.heatmap}
          labels={labels}
          format={(value) => exact(value, locale)}
          compact={dense}
        />
      )}
    </Card>
  );
}
