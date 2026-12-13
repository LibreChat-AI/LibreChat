import { useMemo, useState } from 'react';
import { BarChart, BarLegend, Dropdown, Radio } from '@librechat/client';
import type { TInsightsPoint, TInsightsResponse } from 'librechat-data-provider';
import type { BarNote } from '@librechat/client';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { bucketLabel, compact, exact, exactCurrency, preciseCurrency } from './format';
import { parseValidDate } from './dates';
import { useLocalize } from '~/hooks';
import Card, { Quiet } from './Card';
import { cn } from '~/utils';

type Metric = Exclude<keyof TInsightsPoint, 'date'>;
type Measure = { value: Metric; label: TranslationKeys; description?: TranslationKeys };

const activity: Measure[] = [
  {
    value: 'messages',
    label: 'com_insights_messages',
    description: 'com_insights_activity_messages',
  },
  {
    value: 'conversations',
    label: 'com_insights_total_conversations',
    description: 'com_insights_activity_conversations',
  },
  {
    value: 'users',
    label: 'com_insights_people_short',
    description: 'com_insights_activity_users',
  },
  {
    value: 'totalTokens',
    label: 'com_insights_total_tokens',
    description: 'com_insights_activity_tokens',
  },
];

const spend: Measure = {
  value: 'cost',
  label: 'com_insights_cost',
  description: 'com_insights_cost_definition',
};

const outcomes: Measure[] = [
  { value: 'responses', label: 'com_insights_responses' },
  {
    value: 'completedResponses',
    label: 'com_insights_completed',
    description: 'com_insights_completed_definition',
  },
  {
    value: 'failedResponses',
    label: 'com_insights_failed',
    description: 'com_insights_failed_definition',
  },
  {
    value: 'interruptedResponses',
    label: 'com_insights_interrupted',
    description: 'com_insights_interrupted_definition',
  },
  { value: 'thumbsUp', label: 'com_insights_thumbs_up' },
  { value: 'thumbsDown', label: 'com_insights_thumbs_down' },
];

const layouts = {
  few: { narrow: '@3xl/insights:hidden', wide: '@3xl/insights:flex' },
  many: { narrow: '@5xl/insights:hidden', wide: '@5xl/insights:flex' },
} as const;

type TimelineProps = {
  data: TInsightsResponse;
  locale: string;
  notes: Array<BarNote | null>;
};

/** The period over time against the one before it, one measure at a time so two scales never
 *  share an axis. */
function Timeline({
  title,
  measures,
  footer,
  data,
  locale,
  notes,
}: TimelineProps & { title: string; measures: Measure[]; footer?: ReactNode }) {
  const localize = useLocalize();
  const [picked, setMetric] = useState<Metric>(measures[0].value);
  const selected = measures.find((item) => item.value === picked) ?? measures[0];
  const metric = selected.value;
  const layout = measures.length > activity.length ? layouts.many : layouts.few;
  const hourly = data.range.bucket === 'hour';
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
    return {
      categories: data.timeline.map((point) => bucketLabel(point.date, full)),
      ticks: data.timeline.map((point) => bucketLabel(point.date, short)),
    };
  }, [data.timeline, hourly, locale]);
  const last = data.timeline.length - 1;
  const join = metric === 'users' ? Math.max : (total: number, value: number) => total + value;
  const pick = (line: TInsightsPoint[]) =>
    data.timeline.map((_, index) =>
      line
        .slice(index, index === last ? line.length : index + 1)
        .reduce((total, point) => join(total, point[metric] ?? 0), 0),
    );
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
      values: pick(data.timeline),
      tone: 'primary' as const,
    },
  ];
  const largest = Math.max(0, ...series.flatMap((item) => item.values));
  const empty = largest === 0 && !notes.some((note) => note?.tag);
  const display = (value: number) =>
    metric === 'cost' ? preciseCurrency(value, locale) : exact(value, locale);
  const options = measures.map((item) => ({ value: item.value, label: localize(item.label) }));

  return (
    <Card
      title={title}
      description={selected.description && localize(selected.description)}
      footer={footer}
      action={
        <>
          <div className={layout.narrow}>
            <Dropdown
              value={metric}
              onChange={(value) => setMetric(value as Metric)}
              options={options}
              ariaLabel={localize('com_insights_metric_label')}
              variant="compact"
            />
          </div>
          <div className={cn('hidden items-center gap-3', layout.wide)}>
            <BarLegend series={[...series].reverse()} />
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
        <Quiet>{localize('com_insights_empty_period')}</Quiet>
      ) : (
        <BarChart
          categories={categories}
          ticks={ticks}
          series={series}
          notes={notes}
          label={localize('com_insights_activity_chart', { metric: localize(selected.label) })}
          format={display}
          axisFormat={(value) =>
            metric === 'cost' ? exactCurrency(value, locale) : compact(value, locale)
          }
          /* Shorter in a narrow card, so the bars fill the plot instead of empty headroom. */
          className="h-44 @xl/insights:h-64"
        />
      )}
      {!empty && (
        <div className={cn('mt-3', layout.narrow)}>
          <BarLegend series={[...series].reverse()} />
        </div>
      )}
    </Card>
  );
}

export default function Activity(props: TimelineProps) {
  const { data, locale } = props;
  const localize = useLocalize();
  const { lastUsed, totalCost } = data.summary;
  const recordedCost = totalCost ?? data.previous.totalCost;
  const charted = [...data.timeline, ...data.previousTimeline].some((point) => point.cost != null);
  const measures = recordedCost != null && charted ? [...activity, spend] : activity;
  const used = parseValidDate(lastUsed);

  return (
    <Timeline
      {...props}
      title={localize('com_insights_activity')}
      measures={measures}
      footer={
        data.scope === 'agents' && used ? (
          <p className="text-text-secondary">
            {localize('com_insights_last_used')}{' '}
            <time dateTime={used.toISOString()}>
              {new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
                used,
              )}
            </time>
          </p>
        ) : null
      }
    />
  );
}

export function Outcomes(props: TimelineProps) {
  const localize = useLocalize();
  return (
    <Timeline {...props} title={localize('com_insights_response_outcomes')} measures={outcomes} />
  );
}
