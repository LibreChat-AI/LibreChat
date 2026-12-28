import { X } from 'lucide-react';
import { Alert, Button } from '@librechat/client';
import type { ComponentProps, ReactNode } from 'react';
import { useLocalize } from '~/hooks';

type ButtonProps = ComponentProps<typeof Button>;

export interface ErrorCardAction
  extends Pick<
    ButtonProps,
    'id' | 'onClick' | 'type' | 'form' | 'disabled' | 'aria-disabled' | 'aria-busy'
  > {
  label: ReactNode;
  'data-testid'?: string;
}

interface ErrorCardProps {
  message: ReactNode;
  /** The one recovery action, rendered as an outline button at the end of the row. */
  action?: ErrorCardAction;
  /** Extra or alternative controls at the end of the row, for cards that need more than one. */
  actions?: ReactNode;
  /** Adds a dismiss control after the actions. */
  onDismiss?: () => void;
  className?: string;
}

/**
 * An error notice that offers something to do about it. The message and the actions share one
 * row, the actions at the end, and wrap below the message only when there is no room.
 * Notices with nothing to offer stay a plain `Alert`.
 */
export default function ErrorCard({
  message,
  action,
  actions,
  onDismiss,
  className,
}: ErrorCardProps) {
  const localize = useLocalize();
  const { label, type = 'button', ...actionProps } = action ?? { label: null };
  return (
    <Alert variant="error" className={className}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-40 flex-1 text-sm">{message}</div>
        {action != null && (
          <Button type={type} variant="outline" size="sm" {...actionProps}>
            {label}
          </Button>
        )}
        {actions}
        {onDismiss != null && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={localize('com_ui_dismiss')}
            onClick={onDismiss}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </Alert>
  );
}
