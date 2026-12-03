import { useId, useState } from 'react';
import { JSX } from 'react/jsx-runtime';
import { RotateCw } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import useAutoRetry from '~/hooks/useAutoRetry';
import { LoadingDots } from './LoadingDots';
import { Button } from './Button';
import { cn } from '~/utils';

export interface RetryableErrorLabels {
  /** Idle action, e.g. "Try Again". */
  retry: string;
  /** In-flight action and the announced status, e.g. "Retrying". */
  retrying: string;
  /** Called each tick, e.g. `(seconds) => localize(key, { seconds })`. */
  countdown: (seconds: number) => string;
  /** Omit to hide the reload escape hatch once the automatic attempts run out. */
  reload?: string;
}

export interface RetryableErrorProps {
  /** One heading and at most one line: an error state is read, not studied. */
  title: string;
  detail?: string;
  /** Decorative, rendered inside the circular surface at a fixed size. */
  icon?: LucideIcon;
  /** `neutral` for outcomes that are not faults, such as an empty result. */
  tone?: 'error' | 'neutral';
  labels: RetryableErrorLabels;
  /** Omit to render the message without any action. */
  onRetry?: () => void;
  /** True while the caller's request is in flight. */
  isRetrying?: boolean;
  /** False for failures a repeated request cannot fix; disables the backoff. */
  autoRetry?: boolean;
  /** Backoff steps in milliseconds; see `useAutoRetry` for the default. */
  retryDelaysMs?: readonly number[];
  /** Replaces the default full-height centring. */
  className?: string;
}

/**
 * Auto-height reveal (grid rows 0fr to 1fr) so the card grows and shrinks smoothly as
 * the countdown and reload rows come and go. Closed content stays mounted for the tween,
 * hidden from assistive technology; callers keep any control in it out of the tab order.
 */
function Reveal({ open, children }: { open: boolean; children: ReactNode }): JSX.Element {
  return (
    <div
      aria-hidden={!open || undefined}
      data-state={open ? 'open' : 'closed'}
      className={cn(
        'grid w-full transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none',
        open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
      )}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/**
 * A centred failure state that recovers on its own: bounded automatic retries
 * with a visible countdown, an immediate attempt when connectivity or focus
 * returns, and a reload once the attempts are spent.
 *
 * Copy and classification stay with the caller — this owns the layout, the
 * waiting affordances and the announcement, so every feature that can fail a
 * fetch reports it the same way.
 */
export function RetryableError({
  title,
  detail,
  icon: Icon,
  tone = 'error',
  labels,
  onRetry,
  isRetrying = false,
  autoRetry = true,
  retryDelaysMs,
  className,
}: RetryableErrorProps): JSX.Element {
  const detailId = `${useId()}-detail`;
  const { countdown, isExhausted, retryManually } = useAutoRetry({
    enabled: autoRetry && !!onRetry,
    isRetrying,
    onRetry,
    delaysMs: retryDelaysMs,
  });
  const isWaiting = isRetrying || countdown != null;
  const showReload = isExhausted && !isRetrying && labels.reload != null;
  /* Keeps the last second on screen while the countdown row collapses away. */
  const [shownCountdown, setShownCountdown] = useState(countdown);
  if (countdown != null && countdown !== shownCountdown) {
    setShownCountdown(countdown);
  }

  return (
    <div
      className={cn(
        'flex h-full min-h-full w-full flex-col items-center justify-center gap-5 px-4 py-10 text-center',
        className,
      )}
    >
      <div className="flex flex-col items-center gap-3" role="alert" aria-atomic="true">
        {Icon != null && (
          <span
            className={cn(
              'flex size-11 items-center justify-center rounded-full',
              tone === 'error'
                ? 'bg-status-error-subtle text-status-error'
                : 'bg-surface-tertiary text-text-secondary',
            )}
          >
            <Icon className="size-5" aria-hidden={true} />
          </span>
        )}

        <div className="max-w-sm">
          <h3 className="text-text-primary text-base font-semibold">{title}</h3>
          {detail != null && detail !== '' && (
            <p className="text-text-secondary mt-1 text-sm leading-6" id={detailId}>
              {detail}
            </p>
          )}
        </div>
      </div>

      {onRetry && (
        <div className="flex flex-col items-center">
          <Button
            onClick={() => {
              if (!isRetrying) {
                retryManually();
              }
            }}
            variant="outline"
            size="sm"
            aria-disabled={isRetrying || undefined}
            aria-busy={isRetrying}
            className={cn('min-w-[8rem]', isRetrying && 'opacity-50')}
            aria-describedby={detail ? detailId : undefined}
          >
            {isRetrying ? (
              <>
                {labels.retrying}
                <LoadingDots />
              </>
            ) : (
              <>
                <RotateCw className="size-4" aria-hidden={true} />
                {labels.retry}
              </>
            )}
          </Button>

          <Reveal open={showReload}>
            <div className="pt-2">
              <Button
                variant="link"
                size="sm"
                tabIndex={showReload ? undefined : -1}
                onClick={() => window.location.reload()}
              >
                {labels.reload}
              </Button>
            </div>
          </Reveal>

          {/* Ticks every second, so it stays out of the alert's announcement. */}
          <Reveal open={countdown != null}>
            <p
              className="text-text-tertiary flex items-center justify-center gap-1.5 pt-3.5 text-xs"
              aria-hidden="true"
            >
              {shownCountdown != null && labels.countdown(shownCountdown)}
              <LoadingDots />
            </p>
          </Reveal>
        </div>
      )}

      {/* Polite, and outside the assertive region, so progress never interrupts. */}
      <span className="sr-only" role="status" aria-live="polite">
        {isWaiting ? labels.retrying : ''}
      </span>
    </div>
  );
}

export default RetryableError;
