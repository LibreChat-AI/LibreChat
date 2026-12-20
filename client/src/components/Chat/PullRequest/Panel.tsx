import * as Ariakit from '@ariakit/react';
import type { TConversationPullRequest } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useLocalize } from '~/hooks';
import PullRequestCard from './Card';
import { cn } from '~/utils';

/** Slides in from the anchor's side and fades; reduced motion only fades. */
export const panelClass = cn(
  'border-border-light bg-surface-secondary text-text-primary z-[200] w-80 max-w-[calc(100vw-2rem)] rounded-xl border shadow-lg focus:outline-none',
  'origin-left rtl:origin-right -translate-x-3 rtl:translate-x-3 opacity-0 transition duration-200 ease-out',
  'data-[side=left]:origin-right data-[side=left]:translate-x-3',
  'data-[enter]:translate-x-0 data-[side=left]:data-[enter]:translate-x-0 data-[enter]:opacity-100',
  'data-[leave]:-translate-x-3 rtl:data-[leave]:translate-x-3 data-[side=left]:data-[leave]:translate-x-3 data-[leave]:opacity-0',
  'motion-reduce:translate-x-0 motion-reduce:transition-opacity',
);

/** Slides down from an anchor above it and fades; reduced motion only fades. */
export const panelBelowClass = cn(
  'border-border-light bg-surface-secondary text-text-primary z-[200] w-80 max-w-[calc(100vw-2rem)] rounded-xl border shadow-lg focus:outline-none',
  'origin-top -translate-y-2 opacity-0 transition duration-200 ease-out',
  'data-[enter]:translate-y-0 data-[enter]:opacity-100',
  'data-[leave]:-translate-y-2 data-[leave]:opacity-0',
  'motion-reduce:translate-y-0 motion-reduce:transition-opacity',
);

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
  getAnchorRect,
  className = panelClass,
}: {
  className?: string;
  /** Where focus returns on close, when the anchor the card hangs from is not focusable. */
  finalFocus?: RefObject<HTMLElement | null>;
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
