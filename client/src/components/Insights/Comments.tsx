import { useMemo } from 'react';
import { getTagByKey } from 'librechat-data-provider';
import { ThumbDownIcon, ThumbUpIcon } from '@librechat/client';
import type { TInsightsComment, TInsightsResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { formatDateWithFormatter } from './dates';
import { useLocalize } from '~/hooks';
import Card, { Quiet } from './Card';

function Comment({ comment, date }: { comment: TInsightsComment; date: string }) {
  const localize = useLocalize();
  const positive = comment.rating === 'thumbsUp';
  const Icon = positive ? ThumbUpIcon : ThumbDownIcon;
  const category = comment.tag ? getTagByKey(comment.tag) : null;
  const details = [
    category ? localize(category.label as TranslationKeys) : '',
    comment.agentName,
    date,
  ].filter(Boolean);
  return (
    <li className="flex gap-3 py-3 text-sm first:pt-0 last:pb-0">
      <span
        role="img"
        aria-label={localize(positive ? 'com_insights_thumbs_up' : 'com_insights_thumbs_down')}
        className="text-text-secondary mt-0.5 shrink-0"
      >
        <Icon size="1rem" />
      </span>
      <div className="min-w-0 flex-1">
        <p dir="auto" className="text-text-primary wrap-anywhere whitespace-pre-wrap">
          {comment.text}
        </p>
        <p className="text-text-secondary mt-1 text-xs wrap-anywhere">{details.join(' · ')}</p>
      </div>
    </li>
  );
}

export default function Comments({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const dates = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }), [locale]);

  return (
    <Card
      title={localize('com_insights_feedback_comments')}
      description={localize('com_insights_feedback_comments_definition')}
    >
      {data.comments.length === 0 ? (
        <Quiet>{localize('com_insights_no_feedback_comments')}</Quiet>
      ) : (
        <ul className="divide-border-light divide-y">
          {data.comments.map((comment, index) => (
            <Comment
              key={`${comment.date}-${index}`}
              comment={comment}
              date={formatDateWithFormatter(comment.date, dates)}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}
