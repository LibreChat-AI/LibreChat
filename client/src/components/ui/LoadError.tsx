import { useLayoutEffect } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button, RetryableError } from '@librechat/client';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import { usePanelShown } from '~/Providers/ActivePanelContext';
import { isTransientError } from '~/utils/errors';
import { useLocalize } from '~/hooks';
import ErrorCard from './ErrorCard';
import useAnchor from './anchor';
import Refresh from './Refresh';
import { cn } from '~/utils';

interface LoadErrorProps {
  title: string;
  /** From `useLoadFailure`, or `useStaleFailure` for a line beside rows already shown. */
  failure: LoadFailure;
  /** One line with a Retry: beside rows still shown, or on the page or dialog of a single item. */
  beside?: boolean;
  /** For the Retry of the one line, so a dialog can move focus to it. */
  id?: string;
  className?: string;
  /** For a list whose deployment sets how often it is asked again by itself. */
  retryDelaysMs?: readonly number[];
}

/**
 * What a list or page shows when it could not be loaded: in place of its content, or `beside` the
 * rows it still has. It stays mounted while it retries, and hands the focus to its host when the
 * content takes its place.
 */
export default function LoadError({
  title,
  failure,
  beside = false,
  id,
  className,
  retryDelaysMs,
}: LoadErrorProps) {
  const { error, isRetrying, retry } = failure;
  const localize = useLocalize();
  const ref = useAnchor<HTMLDivElement>(!beside);
  /** A panel out of sight does not keep asking. */
  const shown = usePanelShown();

  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      if (!node?.contains(document.activeElement)) {
        return;
      }
      const hosts: HTMLElement[] = [];
      for (let host = node.parentElement; host; host = host.parentElement) {
        hosts.push(host);
      }
      /* After the commit, which may remove the nearest hosts along with this block. */
      queueMicrotask(() => {
        const host = hosts.find((candidate) => candidate.isConnected);
        if (!host || document.activeElement !== document.body) {
          return;
        }
        if (!host.hasAttribute('tabindex')) {
          host.setAttribute('tabindex', '-1');
          /* A place to continue from, not a control: a ring around it would frame the whole page. */
          host.style.outline = 'none';
          host.addEventListener(
            'blur',
            () => {
              host.removeAttribute('tabindex');
              host.style.outline = '';
            },
            { once: true },
          );
        }
        host.focus({ preventScroll: true });
      });
    };
  }, [ref]);

  return (
    <div ref={ref} className="contents" data-load-error={beside ? undefined : ''}>
      {beside ? (
        <ErrorCard
          className={cn('shrink-0', className)}
          message={title}
          actions={
            /* The wrapper dims a retry in flight. The button itself is never `disabled`, which
               would drop the focus it holds while it asks. */
            <span className={cn('flex shrink-0', isRetrying && 'pointer-events-none opacity-50')}>
              <Button
                id={id}
                type="button"
                variant="outline"
                size="sm"
                onClick={retry}
                aria-disabled={isRetrying}
                aria-busy={isRetrying}
              >
                <Refresh spinning={isRetrying} />
                {localize('com_ui_retry')}
              </Button>
            </span>
          }
        />
      ) : (
        <RetryableError
          icon={TriangleAlert}
          title={title}
          onRetry={retry}
          isRetrying={isRetrying}
          autoRetry={shown && isTransientError(error)}
          retryDelaysMs={retryDelaysMs}
          className={className}
          labels={{
            retry: localize('com_ui_retry'),
            retrying: localize('com_agents_error_retrying'),
            countdown: (seconds) => localize('com_agents_error_retry_countdown', { seconds }),
          }}
        />
      )}
    </div>
  );
}
