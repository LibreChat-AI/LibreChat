import { useRef } from 'react';
import { X } from 'lucide-react';
import type { ReactNode, ReactElement } from 'react';
import type { ButtonProps } from './Button';
import useLocalize from '~/hooks/useLocalize';
import { TooltipAnchor } from './Tooltip';
import Spinner from '~/svgs/Spinner';
import { Button } from './Button';
import { Alert } from './Alert';
import { cn } from '~/utils';

export interface ErrorCardAction
  extends Pick<
    ButtonProps,
    | 'id'
    | 'onClick'
    | 'type'
    | 'form'
    | 'disabled'
    | 'aria-disabled'
    | 'aria-busy'
    | 'aria-describedby'
  > {
  label: ReactNode;
  'data-testid'?: string;
}

export interface ErrorCardProps {
  message: ReactNode;
  variant?: 'error' | 'warning' | 'info' | 'success';
  /** Inside an existing panel or list, omit the second frame. */
  inline?: boolean;
  /** Omit `role="alert"` when the host announces the message itself or keeps it quiet. */
  quiet?: boolean;
  /** Set by the request owner only after an explicit retry has failed. */
  manualRetryFailed?: boolean;
  action?: ErrorCardAction;
  actions?: ReactNode;
  onDismiss?: () => void;
  dismissBusy?: boolean;
  className?: string;
}

/** Keep the original label's width and keyboard focus while the host retries. */
export function RetryAction({
  label,
  retrying,
  onClick,
  disabled,
  'aria-disabled': unavailable,
  'aria-busy': pending,
  ...props
}: ErrorCardAction & { retrying: string }): ReactElement {
  const busy = pending === true || pending === 'true';
  const blocked = busy || unavailable === true || unavailable === 'true';
  const activating = useRef(false);
  return (
    <Button
      {...props}
      variant="outline"
      size="sm-touch"
      className={cn(
        'min-h-theme-button-sm relative h-auto max-w-full shrink-0 wrap-anywhere whitespace-normal',
        blocked && 'pointer-events-none',
      )}
      disabled={!busy && disabled}
      aria-disabled={blocked || undefined}
      aria-busy={busy}
      aria-label={busy ? retrying : undefined}
      onClick={(event) => {
        if (blocked || activating.current || event.detail > 1) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        activating.current = true;
        queueMicrotask(() => {
          activating.current = false;
        });
        onClick?.(event);
      }}
    >
      <span
        className={cn('inline-flex items-center gap-2', busy && 'invisible')}
        aria-hidden={busy}
      >
        {label}
      </span>
      {busy && <Spinner tone="current" className="absolute size-4" />}
    </Button>
  );
}

export function ErrorCard({
  message,
  action,
  actions,
  variant = 'error',
  inline,
  quiet,
  manualRetryFailed,
  onDismiss,
  dismissBusy,
  className,
}: ErrorCardProps): ReactElement {
  const localize = useLocalize();
  const dismiss = localize('com_ui_dismiss');
  return (
    <Alert
      variant={variant}
      quiet={quiet}
      className={cn(inline && 'gap-2 rounded-none border-0 bg-transparent p-0', className)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[min(100%,8rem)] flex-1 wrap-anywhere">
          {message}
          {manualRetryFailed && <div>{localize('com_ui_retry_refresh_hint')}</div>}
        </div>
        {action && <RetryAction {...action} retrying={localize('com_agents_error_retrying')} />}
        {actions}
        {onDismiss && (
          <TooltipAnchor
            description={dismiss}
            aria-label={dismiss}
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={cn(dismissBusy && 'pointer-events-none opacity-50')}
                aria-disabled={dismissBusy || undefined}
                aria-busy={dismissBusy || undefined}
                onClick={(event) => (dismissBusy ? event.preventDefault() : onDismiss())}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        )}
      </div>
    </Alert>
  );
}
