import { useLocalize } from '@librechat/client';
import { CircleDot, GitPullRequest, Webhook } from 'lucide-react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { parseEventOrigin, parsePostedOrigin } from '../../core/parts/origin';

/**
 * The label of each event type the catalog lists. Any other type reads as a GitHub event when
 * it is about a pull request, and as an outside event otherwise.
 */
const LABELS: Readonly<Record<string, string>> = {
  'linear.issue.create': 'com_ui_events_origin_issue_created',
  'linear.issue.update': 'com_ui_events_origin_issue_updated',
  'linear.comment.create': 'com_ui_events_origin_comment',
  'github.pull_request_review.submitted': 'com_ui_events_origin_review',
  'github.pull_request_review_comment.created': 'com_ui_events_origin_review_comment',
  'github.issue_comment.created': 'com_ui_events_origin_comment',
  'github.check_suite.completed': 'com_ui_events_origin_checks',
  'github.pull_request.closed': 'com_ui_events_origin_closed',
};

/**
 * Where the first message of a turn an event subscription started came from: the event, the
 * pull request it was about, linked, and the account that caused it. Nothing the event's
 * authors wrote beyond those names is shown here: the message itself is the subscription's
 * prompt, and the event's text goes to the model as labelled data.
 *
 * A turn that answers several events at once says how many and names the pull request; the
 * accounts behind them are several, so none is named.
 */
export default function EventOrigin({
  message,
}: {
  message: Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'>;
}): ReactElement | null {
  const localize = useLocalize();
  const origin = parseEventOrigin(message);
  if (origin == null) return <PostedRow message={message} />;
  const several = origin.count != null;
  const event = several
    ? localize('com_ui_events_origin_batch', { count: origin.count })
    : localize(
        LABELS[origin.type] ??
          (origin.pull ? 'com_ui_events_origin_generic' : 'com_ui_events_origin_outside'),
      );
  const { item } = origin;
  const Icon = origin.pull ? GitPullRequest : CircleDot;
  return (
    <p className="text-text-secondary mb-1 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs">
      <span className="sr-only">
        {several
          ? localize('com_ui_events_origin_batch_on', { 0: event, 1: item })
          : localize('com_ui_events_origin', { 0: event, 1: item, 2: origin.actor })}
      </span>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span aria-hidden="true">{event}</span>
      <span aria-hidden="true">·</span>
      {origin.url != null ? (
        <a
          href={origin.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-text-primary min-w-0 truncate underline-offset-2 hover:underline focus-visible:underline"
          aria-label={localize(
            origin.pull ? 'com_ui_events_origin_open' : 'com_ui_events_origin_open_item',
            { 0: item },
          )}
        >
          {item}
        </a>
      ) : (
        <span aria-hidden="true" className="text-text-primary min-w-0 truncate">
          {item}
        </span>
      )}
      {!several && (
        <>
          <span aria-hidden="true">·</span>
          <span aria-hidden="true" className="min-w-0 truncate">
            {origin.actor}
          </span>
        </>
      )}
    </p>
  );
}

/**
 * The origin of a turn an event about no item started, such as a delivery a webhook source
 * posted: the source's kind and the sender's own name for the event. The body goes to the
 * model as labelled data and is not shown here.
 */
function PostedRow({
  message,
}: {
  message: Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'>;
}): ReactElement | null {
  const localize = useLocalize();
  const origin = parsePostedOrigin(message);
  if (origin == null) return null;
  const source = localize('com_ui_events_origin_webhook');
  return (
    <p className="text-text-secondary mb-1 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs">
      <span className="sr-only">
        {origin.kind != null
          ? localize('com_ui_events_origin_posted', { 0: origin.kind, 1: source })
          : source}
      </span>
      <Webhook aria-hidden="true" className="size-3.5 shrink-0" />
      <span aria-hidden="true">{source}</span>
      {origin.kind != null && (
        <>
          <span aria-hidden="true">·</span>
          <span aria-hidden="true" className="text-text-primary min-w-0 truncate">
            {origin.kind}
          </span>
        </>
      )}
    </p>
  );
}
