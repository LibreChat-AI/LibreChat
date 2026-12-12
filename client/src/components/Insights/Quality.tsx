import type { TInsightsResponse } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { percent } from './format';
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

/** How the responses landed: the feedback people left and the ones that failed. */
export default function Quality({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const { responses, errors, positive, negative } = data.quality;
  const { completedResponses: completed, interruptedResponses: interrupted } = data.summary;
  const rated = positive + negative;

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
        {completed != null && (
          <Row
            label={localize('com_insights_completed')}
            value={responses > 0 ? percent(completed / responses, locale) : '–'}
            share={responses > 0 ? completed / responses : 0}
            note={localize('com_insights_completed_of', { count: completed, total: responses })}
            tone="good"
          />
        )}
        <Row
          label={localize('com_insights_error_rate')}
          value={responses > 0 ? percent(errors / responses, locale) : '–'}
          share={responses > 0 ? errors / responses : 0}
          note={localize('com_insights_errors_of', { count: errors, total: responses })}
          tone="bad"
        />
        {interrupted != null && (
          <Row
            label={localize('com_insights_interrupted')}
            value={responses > 0 ? percent(interrupted / responses, locale) : '–'}
            share={responses > 0 ? interrupted / responses : 0}
            note={localize('com_insights_interrupted_of', { count: interrupted, total: responses })}
            tone="bad"
          />
        )}
      </ul>
    </Card>
  );
}
