import { useId, useRef } from 'react';
import { isAxiosError } from 'axios';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Rss, X } from 'lucide-react';
import { Button, EmptyState, Label, TooltipAnchor } from '@librechat/client';
import type { ListedWatch, Subscription } from 'librechat-data-provider';
import { eventLabels, watchPauses } from '~/components/SidePanel/Agents/Events/labels';
import { useFollowedItems, useStopWatch } from '~/data-provider/Events';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useLocalize } from '~/hooks';

/** Stopping one that already ended leaves it ended. */
const isGone = (error: unknown) => isAxiosError(error) && error.response?.status === 404;

/** The pull requests and issues that chats follow under one trigger, each with its chat. */
export default function EventFollowed({ subscription }: { subscription: Subscription }) {
  const id = useId();
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const headingRef = useRef<HTMLElement>(null);
  const followed = useFollowedItems(subscription.id);
  const stop = useStopWatch();
  const items = followed.data ?? [];

  const describe = ({ events, expiresAt, paused }: ListedWatch): string => {
    if (paused != null) return localize(watchPauses[paused]);
    const until = localize('com_ui_events_followed_until', {
      0: new Date(expiresAt).toLocaleDateString(i18n.language, { dateStyle: 'medium' }),
    });
    if (events == null) return until;
    const types = events.map((type) =>
      type in eventLabels ? localize(eventLabels[type as keyof typeof eventLabels]) : type,
    );
    return `${until} · ${types.join(', ')}`;
  };
  const remove = (watch: ListedWatch) =>
    stop.mutate(watch.id, {
      /** The button that was pressed is gone with its row. */
      onSuccess: () => headingRef.current?.focus(),
    });

  return (
    <section
      ref={headingRef}
      tabIndex={-1}
      aria-labelledby={id}
      data-testid="event-followed"
      className="flex flex-col gap-1.5 outline-none"
    >
      <Label id={id} variant="section">
        {localize('com_ui_events_followed')}
      </Label>
      <p className="text-text-secondary text-xs">{localize('com_ui_events_followed_info')}</p>
      {followed.isLoading && (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_ui_events_followed_loading')}
        </p>
      )}
      {followed.isError && (
        <p role="alert" className="text-text-destructive flex items-center gap-2 text-xs">
          <span>{localize('com_ui_events_followed_error')}</span>
          <Button
            type="button"
            variant="link"
            size="xs"
            disabled={followed.isFetching}
            onClick={() => void followed.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </p>
      )}
      {followed.isSuccess && items.length === 0 && (
        <EmptyState icon={Rss} title={localize('com_ui_events_followed_none')} />
      )}
      {items.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {items.map((watch) => (
            <li key={watch.id} className="flex items-center gap-2 text-xs">
              <span className="flex min-w-0 flex-1 flex-col">
                {watch.url ? (
                  <a
                    href={watch.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-text-primary truncate font-medium hover:underline"
                  >
                    {watch.label}
                  </a>
                ) : (
                  <span className="text-text-primary truncate font-medium">{watch.label}</span>
                )}
                <span className="text-text-secondary wrap-anywhere">{describe(watch)}</span>
              </span>
              <TooltipAnchor
                description={localize('com_ui_automations_open_chat')}
                render={
                  <Button asChild variant="ghost" size="icon-xs">
                    <GuardedLink
                      to={`/c/${encodeURIComponent(watch.conversationId)}`}
                      aria-label={localize('com_ui_events_followed_open', { 0: watch.label })}
                    >
                      <MessageSquare className="size-4" aria-hidden="true" />
                    </GuardedLink>
                  </Button>
                }
              />
              <TooltipAnchor
                description={localize('com_ui_remove')}
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={stop.isLoading && stop.variables === watch.id}
                    aria-label={localize('com_ui_events_watch_stop', { 0: watch.label })}
                    onClick={() => remove(watch)}
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                }
              />
            </li>
          ))}
        </ul>
      )}
      {stop.isError && !isGone(stop.error) && (
        <p role="alert" className="text-text-destructive text-xs">
          {localize('com_ui_events_watch_stop_error')}
        </p>
      )}
    </section>
  );
}
