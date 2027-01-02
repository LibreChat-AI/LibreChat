import { useMemo, useState } from 'react';
import { SectionIcons, EmptyState, BarChart, BarLegend, Dropdown, Radio } from '@librechat/client';
import type { TInsightsPoint, TInsightsResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { bucketLabel, compact, exact } from './format';
import { useLocalize } from '~/hooks';
import Card from './Card';

type Metric = 'messages' | 'conversations' | 'users' | 'totalTokens';

const metrics: Array<{ value: Metric; label: TranslationKeys }> = [
  {
    value: 'messages',
    label: 'com_insights_messages',
  },
  {
    value: 'conversations',
    label: 'com_insights_total_conversations',
  },
  {
    value: 'users',
    label: 'com_insights_people_short',
  },
  {
    value: 'totalTokens',
    label: 'com_insights_total_tokens',
  },
];

/** The period over time against the one before it, one measure at a time so two scales never
 *  share an axis. */
export default function Activity({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const [metric, setMetric] = useState<Metric>('messages');
  const hourly = data.range.bucket === 'hour';
  // Equal durations can span different numbers of local dates or hours.
  const extra =
    data.scope === 'agents' ? Math.max(0, data.previousTimeline.length - data.timeline.length) : 0;
  const { categories, ticks } = useMemo(() => {
    const full = new Intl.DateTimeFormat(
      locale,
      hourly
        ? { weekday: 'short', hour: 'numeric', minute: '2-digit' }
        : { weekday: 'short', month: 'short', day: 'numeric' },
    );
    const short = new Intl.DateTimeFormat(
      locale,
      hourly ? { hour: 'numeric' } : { month: 'short', day: 'numeric' },
    );
    const points = extra
      ? [...data.previousTimeline.slice(0, extra), ...data.timeline]
      : data.timeline;
    return {
      categories: points.map((point) => bucketLabel(point.date, full)),
      ticks: points.map((point) => bucketLabel(point.date, short)),
    };
  }, [data.timeline, data.previousTimeline, extra, hourly, locale]);
  const pick = (line: TInsightsPoint[], offset = 0) =>
    categories.map((_, index) => line[index - offset]?.[metric] ?? 0);
  const series = [
    {
      id: 'previous',
      label: localize('com_insights_previous_period'),
      values: pick(data.previousTimeline),
      tone: 'muted' as const,
    },
    {
      id: 'current',
      label: localize('com_insights_this_period'),
      values: pick(data.timeline, extra),
      tone: 'primary' as const,
    },
  ];
  const empty = series.every((item) => item.values.every((value) => value === 0));
  const selected = metrics.find((item) => item.value === metric) ?? metrics[0];
  const options = metrics.map((item) => ({ value: item.value, label: localize(item.label) }));

  return (
    <Card
      title={localize('com_insights_activity')}
      action={
        <>
          <Dropdown
            value={metric}
            onChange={(value) => setMetric(value as Metric)}
            options={options}
            ariaLabel={localize('com_insights_metric_label')}
            variant="compact"
            className="@3xl/insights:hidden"
          />
          <div className="hidden items-center gap-3 @3xl/insights:flex">
            <BarLegend striped series={[...series].reverse()} />
            <Radio
              size="sm"
              value={metric}
              onChange={(value) => setMetric(value as Metric)}
              aria-label={localize('com_insights_metric_label')}
              options={options}
            />
          </div>
        </>
      }
    >
      {empty ? (
        <EmptyState icon={SectionIcons.insights} title={localize('com_insights_empty_period')} />
      ) : (
        <BarChart
          striped
          categories={categories}
          ticks={ticks}
          series={series}
          label={localize('com_insights_activity_chart', { metric: localize(selected.label) })}
          format={(value) => exact(value, locale)}
          axisFormat={(value) => compact(value, locale)}
          /* Shorter in a narrow card, so the bars fill the plot instead of empty headroom. */
          className="h-44 @xl/insights:h-64"
        />
      )}
      {!empty && (
        <div className="mt-3 @3xl/insights:hidden">
          <BarLegend striped series={[...series].reverse()} />
        </div>
      )}
    </Card>
  );
}
