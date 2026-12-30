import * as Ariakit from '@ariakit/react';
import type { TConversationPullRequest } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useLocalize } from '~/hooks';
import PullRequestCard from './Card';

/** Grows from the anchor edge via `--popover-transform-origin` and honors reduced motion. */
export const panelClass =
  'animate-popover border-border-light bg-surface-secondary text-text-primary z-[200] w-80 max-w-[calc(100vw-2rem)] rounded-xl border shadow-lg focus:outline-none';

/**
 * The card as a hovercard beside its anchor. It is portaled, and a portal's events still bubble
 * to the React tree that rendered it, so anything that sits inside a clickable row stops them
 * here: a click on the card must not open the row it hangs from.
 */
export default function PullRequestPanel({
  store,
  pullRequest,
  refreshFailed,
  onRetry,
  finalFocus,
  flip = true,
  getAnchorRect,
  className = panelClass,
}: {
  className?: string;
  /** Where focus returns on close, when the anchor the card hangs from is not focusable. */
  finalFocus?: RefObject<HTMLElement | null>;
  /** Fallback placements when the preferred side overflows the viewport. */
  flip?: Ariakit.HovercardProps['flip'];
  /** Custom anchor rect when the hover zone (e.g. a full row) is wider than the visual icon. */
  getAnchorRect?: Ariakit.HovercardProps['getAnchorRect'];
  store: Ariakit.HovercardStore;
  pullRequest: TConversationPullRequest;
  refreshFailed: boolean;
  onRetry: () => void;
}) {
  const localize = useLocalize();
  const panelElement = Ariakit.useStoreState(store, 'contentElement');
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  return (
    <Ariakit.Hovercard
      store={store}
      gutter={8}
      flip={flip}
      portal
      unmountOnHide
      autoFocusOnShow={false}
      finalFocus={finalFocus}
      getAnchorRect={getAnchorRect}
      aria-label={localize('com_ui_pull_request')}
      className={className}
      onClick={stop}
      onDoubleClick={stop}
      onContextMenu={stop}
      onKeyDown={stop}
    >
      <PullRequestCard
        pullRequest={pullRequest}
        refreshFailed={refreshFailed}
        onRetry={onRetry}
        portalElement={panelElement}
      />
    </Ariakit.Hovercard>
  );
}
