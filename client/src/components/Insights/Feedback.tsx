import { FEEDBACK_TAGS } from 'librechat-data-provider';
import { BarList, ThumbDownIcon, ThumbUpIcon } from '@librechat/client';
import type { TInsightsResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import Card, { Quiet } from './Card';
import { exact } from './format';

export default function Feedback({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const counts = new Map(data.summary.feedback.categories.map(({ key, count }) => [key, count]));
  const rows = FEEDBACK_TAGS.map(({ key, label, direction }) => ({
    key,
    label,
    positive: direction === 'thumbsUp',
    count: counts.get(key) ?? 0,
  }))
    .filter(({ count }) => count > 0)
    .sort((left, right) => right.count - left.count);

  return (
    <Card
      title={localize('com_insights_feedback_categories')}
      description={localize('com_insights_feedback_categories_definition')}
    >
      {rows.length === 0 ? (
        <Quiet>{localize('com_insights_no_feedback_categories')}</Quiet>
      ) : (
        <BarList
          label={localize('com_insights_feedback_categories')}
          rows={rows.map(({ key, label, positive, count }) => {
            const Icon = positive ? ThumbUpIcon : ThumbDownIcon;
            return {
              id: key,
              label: localize(label as TranslationKeys),
              leading: (
                <span
                  role="img"
                  aria-label={localize(
                    positive ? 'com_insights_thumbs_up' : 'com_insights_thumbs_down',
                  )}
                  className="text-text-secondary shrink-0"
                >
                  <Icon size="1rem" />
                </span>
              ),
              value: count,
              display: exact(count, locale),
            };
          })}
        />
      )}
    </Card>
  );
}
