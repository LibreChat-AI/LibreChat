import type { TInsightsResponse } from 'librechat-data-provider';
import { change, percent } from './format';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import Card from './Card';

function Row({
  label,
  value,
  share,
  note,
  tone,
}: {
  label: string;
  value: string;
  /** 0 to 1, for the bar. */
  share: number;
  note: string;
  tone: 'good' | 'bad';
}) {
  return (
    <li>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="text-text-primary font-medium">{label}</span>
        <span className="text-text-primary font-semibold tabular-nums">{value}</span>
      </div>
      <div
        aria-hidden="true"
        className="bg-surface-tertiary mt-2 h-1.5 overflow-hidden rounded-full"
      >
        <div
          className={cn('h-full rounded-full', tone === 'good' ? 'bg-series-7' : 'bg-series-2')}
          style={{ width: `${Math.min(100, Math.max(share > 0 ? 2 : 0, share * 100))}%` }}
        />
      </div>
      <p className="text-text-secondary mt-1.5 text-xs">{note}</p>
    </li>
  );
}

/** How the responses landed: the feedback people left, the ones that failed, and how long
 *  conversations run. */
export default function Quality({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const { responses, errors, positive, negative } = data.quality;
  const rated = positive + negative;
  const depth = (summary: TInsightsResponse['summary']) =>
    summary.totalConversations > 0 ? summary.totalMessages / summary.totalConversations : 0;
  const current = depth(data.summary);
  const delta = change(current, depth(data.previous));
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

  return (
    <Card
      title={localize('com_insights_quality')}
      description={localize('com_insights_quality_definition')}
    >
      <ul className="flex flex-col gap-5">
        <Row
          label={localize('com_insights_satisfaction')}
          value={rated > 0 ? percent(positive / rated, locale) : '–'}
          share={rated > 0 ? positive / rated : 0}
          note={localize('com_insights_ratings_split', { positive, negative })}
          tone="good"
        />
        <Row
          label={localize('com_insights_error_rate')}
          value={responses > 0 ? percent(errors / responses, locale) : '–'}
          share={responses > 0 ? errors / responses : 0}
          note={localize('com_insights_errors_of', { count: errors, total: responses })}
          tone="bad"
        />
        <li>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="text-text-primary font-medium">{localize('com_insights_depth')}</span>
            <span className="text-text-primary font-semibold tabular-nums">
              {current > 0 ? number.format(current) : '–'}
            </span>
          </div>
          <p className="text-text-secondary mt-1.5 text-xs">
            {delta == null
              ? localize('com_insights_depth_definition')
              : localize('com_insights_depth_change', {
                  value: number.format(depth(data.previous)),
                })}
          </p>
        </li>
      </ul>
    </Card>
  );
}
