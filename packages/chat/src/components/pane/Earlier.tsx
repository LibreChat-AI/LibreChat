import { cn, Button, ErrorCard, useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { FollowedChat } from '../../react/follow';
import { useChatSurface } from '../../react/subagents/surface';
import { getMessageRowWidthClass } from '../messages/width';
import { useRetryLoad } from '../../react/retry';

/**
 * The start of what a followed conversation has read so far, when older rows exist: a control
 * that reads the page before it. A long conversation is read a page at a time, so this is how
 * the rest of it is reached; nothing is drawn once the first row is in.
 */
export default function EarlierMessages({
  followed,
  scope,
}: {
  followed: Pick<
    FollowedChat,
    'hasEarlier' | 'isLoadingEarlier' | 'isEarlierError' | 'earlierError' | 'loadEarlier'
  >;
  scope?: string;
}): ReactNode {
  const localize = useLocalize();
  const { maximizeChatSpace } = useChatSurface();
  const { hasEarlier, isLoadingEarlier, isEarlierError, earlierError, loadEarlier } = followed;
  const failure = useRetryLoad({
    isError: isEarlierError,
    error: earlierError,
    isFetching: isLoadingEarlier,
    active: hasEarlier,
    scope,
    retry: loadEarlier,
  });
  if (!hasEarlier) {
    return null;
  }
  return (
    <div
      data-earlier-messages
      className={cn(
        'mx-auto flex min-w-0 flex-col items-center gap-2 px-4 pt-1 pb-2 text-sm',
        getMessageRowWidthClass({ fullWidth: maximizeChatSpace }),
      )}
    >
      {failure.visible ? (
        <ErrorCard
          inline
          message={localize('com_ui_earlier_messages_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={failure.action(localize('com_ui_retry'))}
        />
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isLoadingEarlier}
          aria-busy={isLoadingEarlier || undefined}
          onClick={loadEarlier}
        >
          {isLoadingEarlier ? localize('com_ui_loading') : localize('com_ui_earlier_messages_show')}
        </Button>
      )}
    </div>
  );
}
