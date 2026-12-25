import { useId, useState } from 'react';
import { Button, useLanguage, useLocalize } from '@librechat/client';
import { ChevronRight, CircleDot, GitPullRequest, Webhook } from 'lucide-react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import { parseEventOrigin, parsePostedOrigin } from '../../core/parts/origin';
import useLazyCollapseBody from '../../react/parts/useLazyCollapseBody';
import { useMessagesHost } from '../../react/messages/host';
import useExpandCollapse from '../parts/useExpandCollapse';
import { getMessageTimestamp } from './time';

/**
 * The label of each event type the catalog lists. Any other type reads as a GitHub event when
 * it is about a pull request, and as an outside event otherwise.
 */
export const EVENT_LABELS: Readonly<Record<string, string>> = {
  'linear.issue.create': 'com_ui_events_origin_issue_created',
  'linear.issue.update': 'com_ui_events_origin_issue_updated',
  'linear.comment.create': 'com_ui_events_origin_comment',
  'github.pull_request_review.submitted': 'com_ui_events_origin_review',
  'github.pull_request_review_comment.created': 'com_ui_events_origin_review_comment',
  'github.issue_comment.created': 'com_ui_events_origin_comment',
  'github.check_suite.completed': 'com_ui_events_origin_checks',
  'github.pull_request.closed': 'com_ui_events_origin_closed',
  'github.issues.opened': 'com_ui_events_origin_issue_opened',
  'github.issues.reopened': 'com_ui_events_origin_issue_reopened',
  'github.issues.commented': 'com_ui_events_origin_comment',
};

type EventMessage = Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'> &
  Partial<Pick<TMessage, 'text' | 'messageId'>>;

/**
 * The turn an event subscription started, drawn as the event rather than as a message the
 * reader sent: what happened, to which item (linked), who caused it and when, the way to the
 * subscription it ran under, and, folded away, the instructions the agent was given. Nothing
 * the event's authors wrote beyond those names is shown: the event's text went to the model as
 * labelled data.
 *
 * A turn that answers several events at once says how many and names the pull request; the
 * accounts behind them are several, so none is named.
 */
export default function EventOrigin({
  message,
  agentId,
}: {
  message: EventMessage;
  /** The conversation's agent, whose Events section holds the subscription. */
  agentId?: string | null;
}): ReactElement | null {
  const localize = useLocalize();
  const origin = parseEventOrigin(message);
  if (origin == null) return <PostedCard message={message} agentId={agentId} />;
  const several = origin.count != null;
  const event = several
    ? localize('com_ui_events_origin_batch', { count: origin.count })
    : localize(
        EVENT_LABELS[origin.type] ??
          (origin.pull ? 'com_ui_events_origin_generic' : 'com_ui_events_origin_outside'),
      );
  const { item } = origin;
  const Icon = origin.pull && !origin.mixed ? GitPullRequest : CircleDot;
  const mixed = origin.mixed
    ? localize('com_ui_events_origin_batch_mixed', { 0: event })
    : undefined;
  let summary = mixed;
  if (summary == null) {
    summary = several
      ? localize('com_ui_events_origin_batch_on', { 0: event, 1: item })
      : localize('com_ui_events_origin', { 0: event, 1: item, 2: origin.actor });
  }
  return (
    <Card
      summary={summary}
      icon={<Icon aria-hidden="true" className="size-4 shrink-0" />}
      event={mixed ?? event}
      subject={
        !origin.mixed &&
        (origin.url != null ? (
          <a
            href={origin.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-text-primary min-w-0 truncate underline underline-offset-2"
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
        ))
      }
      actor={several ? undefined : origin.actor}
      at={origin.at}
      subscription={origin.subscription}
      agentId={agentId}
      instructions={message.text}
      messageId={message.messageId}
    />
  );
}

/**
 * The turn an event about no item started, such as a delivery a webhook source posted: the
 * source's kind and the sender's own name for the event. The body went to the model as
 * labelled data and is not shown here.
 */
function PostedCard({
  message,
  agentId,
}: {
  message: EventMessage;
  agentId?: string | null;
}): ReactElement | null {
  const localize = useLocalize();
  const origin = parsePostedOrigin(message);
  if (origin == null) return null;
  const source = localize('com_ui_events_origin_webhook');
  return (
    <Card
      summary={
        origin.kind != null
          ? localize('com_ui_events_origin_posted', { 0: origin.kind, 1: source })
          : source
      }
      icon={<Webhook aria-hidden="true" className="size-4 shrink-0" />}
      event={source}
      subject={
        origin.kind != null ? (
          <span aria-hidden="true" className="text-text-primary min-w-0 truncate">
            {origin.kind}
          </span>
        ) : undefined
      }
      at={origin.at}
      subscription={origin.subscription}
      agentId={agentId}
      instructions={message.text}
      messageId={message.messageId}
    />
  );
}

function Card({
  summary,
  icon,
  event,
  subject,
  actor,
  at,
  subscription,
  agentId,
  instructions,
  messageId,
}: {
  /** The whole event in one sentence, for screen readers; the visible parts are hidden from them. */
  summary: string;
  icon: ReactNode;
  event: string;
  subject?: ReactNode;
  actor?: string;
  at: string;
  subscription: string;
  agentId?: string | null;
  instructions?: string;
  messageId?: string | null;
}): ReactElement {
  const localize = useLocalize();
  const language = useLanguage();
  const host = useMessagesHost();
  /** Always shown, unlike a row's own timestamp, which waits for the row to be hovered: when
   *  the event happened is part of what it says. */
  const when = getMessageTimestamp(at, language, host.useHour12());
  const panel = useId();
  const [open, setOpen] = useState(false);
  const { ref: panelRef } = useExpandCollapse(open);
  const { shouldRenderBody, mountBody, handleTransitionEnd } = useLazyCollapseBody(open);
  const link = host.renderEventSubscription?.({ subscription, agentId });
  const text = instructions?.trim() ?? '';
  const meta: ReactNode[] = [];
  if (actor != null) {
    meta.push(
      <span key="actor" aria-hidden="true" className="min-w-0 truncate">
        {actor}
      </span>,
    );
  }
  if (when != null) {
    meta.push(
      <time key="when" dateTime={when.iso}>
        {when.absolute}
      </time>,
    );
  }
  if (link != null && link !== false) {
    meta.push(<span key="link">{link}</span>);
  }
  return (
    <div
      data-testid="event-turn"
      className="border-border-light bg-surface-secondary flex w-fit max-w-full min-w-0 flex-col gap-1 rounded-xl border px-3 py-2"
    >
      <p className="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1.5 text-sm">
        <span className="sr-only">{summary}</span>
        {icon}
        <span aria-hidden="true" className="text-text-primary font-medium">
          {event}
        </span>
        {subject != null && (
          <>
            <span aria-hidden="true">·</span>
            {subject}
          </>
        )}
      </p>
      {meta.length > 0 && (
        <p className="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs">
          {meta.flatMap((part, index) =>
            index === 0
              ? [part]
              : [
                  /** Hidden when what follows draws nothing, such as a host that offers no way
                   *  to the subscription yet, so the line never ends on a separator. */
                  <span key={`dot-${index}`} aria-hidden="true" className="[&:has(+:empty)]:hidden">
                    ·
                  </span>,
                  part,
                ],
          )}
        </p>
      )}
      {messageId != null && host.renderEventNotice?.({ subscription, agentId, messageId })}
      {text !== '' && (
        <div className="flex min-w-0 flex-col items-start">
          <Button
            type="button"
            variant="text-action"
            size="bare-xs"
            aria-expanded={open}
            aria-controls={panel}
            onClick={() => {
              mountBody();
              setOpen((value) => !value);
            }}
          >
            <ChevronRight
              aria-hidden="true"
              className={
                open
                  ? 'size-3.5 rotate-90 transition-transform duration-200 ease-out motion-reduce:transition-none'
                  : 'size-3.5 transition-transform duration-200 ease-out motion-reduce:transition-none'
              }
            />
            {localize('com_ui_events_instructions')}
          </Button>
          <div
            id={panel}
            className="part-expand"
            data-expanded={open}
            aria-hidden={!open}
            onTransitionEnd={handleTransitionEnd}
          >
            <div ref={panelRef} className="min-h-0 min-w-0 overflow-hidden">
              {shouldRenderBody && (
                <p className="text-text-primary mt-1 text-sm break-words whitespace-pre-wrap">
                  {text}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
