import * as React from 'react';
import { ClassProp } from 'class-variance-authority/types';
import { cva, type VariantProps } from 'class-variance-authority';
import { Info, AlertCircle, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { cn } from '~/utils';

const alertVariants: (
  props?:
    | ({
        variant?:
          | 'info'
          | 'success'
          | 'warning'
          | 'error'
          | 'error-quiet'
          | 'neutral'
          | null
          | undefined;
        elevation?: 'flat' | 'raised' | null | undefined;
        size?: 'default' | 'roomy' | null | undefined;
      } & ClassProp)
    | undefined,
) => string = cva(
  'relative flex items-baseline gap-3 rounded-xl border border-border-light px-4 py-3 text-sm',
  {
    variants: {
      variant: {
        info: 'border-status-info-border bg-status-info-subtle text-status-info has-[button]:text-[color:color-mix(in_srgb,rgb(var(--status-info))_76%,rgb(var(--text-primary)))]',
        success: 'border-status-success-border bg-status-success-subtle text-status-success',
        warning: 'border-status-warning-border bg-status-warning-subtle text-status-warning',
        error: 'border-alert-error-border bg-alert-error-fill text-status-error',
        /** An error stated among other failures in a transcript, which read in the ordinary copy
         *  color: the border and fill still mark it as an error. */
        'error-quiet': 'border-alert-error-border bg-alert-error-fill text-text-secondary',
        neutral: 'border-status-neutral-border bg-status-neutral-subtle text-status-neutral',
      },
      /** `raised` lifts a notice off the surface it sits on with the lightest shadow. */
      elevation: {
        flat: '',
        raised: 'shadow-xs',
      },
      /** `roomy` gives a standalone notice, such as a form's outcome, more air than an inline one. */
      size: {
        default: '',
        roomy: 'px-6 py-4',
      },
    },
    defaultVariants: {
      variant: 'info',
      elevation: 'flat',
      size: 'default',
    },
  },
);

type AlertVariant = NonNullable<VariantProps<typeof alertVariants>['variant']>;

export const AlertTone: React.Context<AlertVariant | null> =
  React.createContext<AlertVariant | null>(null);

const defaultIcons: Record<AlertVariant, React.ComponentType<{ className?: string }>> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: AlertCircle,
  'error-quiet': AlertCircle,
  neutral: Info,
};

export interface AlertProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof alertVariants> {
  /** Override the default per-variant icon, or pass `false` to hide it. */
  icon?: React.ReactNode | false;
  /** Omit the default `role="alert"` when the host announces the message itself or keeps it quiet. */
  quiet?: boolean;
}

const Alert: React.ForwardRefExoticComponent<AlertProps & React.RefAttributes<HTMLDivElement>> =
  React.forwardRef<HTMLDivElement, AlertProps>(
    (
      {
        className,
        variant = 'info',
        elevation,
        size,
        icon,
        quiet = false,
        role = 'alert',
        children,
        ...props
      },
      ref,
    ) => {
      const resolvedVariant = (variant ?? 'info') as AlertVariant;
      const DefaultIcon = defaultIcons[resolvedVariant];
      return (
        <div
          ref={ref}
          role={quiet ? undefined : role}
          className={cn(alertVariants({ variant, elevation, size }), className)}
          {...props}
        >
          {icon !== false && (
            /* An invisible letter stands in front of the icon and lines up with the first line
               of the message, so the icon stays beside it when the message wraps and when a
               taller button shares the row. */
            <span
              className="flex h-5 shrink-0 items-center before:invisible before:w-0 before:content-['x']"
              aria-hidden="true"
            >
              {icon ?? <DefaultIcon className="size-4" />}
            </span>
          )}
          <AlertTone.Provider value={resolvedVariant}>
            <div className="min-w-0 flex-1">{children}</div>
          </AlertTone.Provider>
        </div>
      );
    },
  );
Alert.displayName = 'Alert';

export { Alert, alertVariants };
