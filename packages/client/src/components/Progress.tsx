import * as React from 'react';
import { ClassProp } from 'class-variance-authority/types';
import * as ProgressPrimitive from '@radix-ui/react-progress';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '~/utils';

/** Fill tone for the indicator; the track stays neutral in every variant. */
const progressIndicatorVariants: (
  props?:
    | ({
        variant?: 'default' | 'warning' | 'error' | null | undefined;
      } & ClassProp)
    | undefined,
) => string = cva(
  'h-full w-full flex-1 transition-[transform,background-color,visibility] duration-theme-normal ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
  {
    variants: {
      variant: {
        default: 'bg-surface-inverted',
        warning: 'bg-status-warning',
        error: 'bg-status-error',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface ProgressProps
  extends React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>,
    VariantProps<typeof progressIndicatorVariants> {}

const Progress: React.ForwardRefExoticComponent<
  ProgressProps & React.RefAttributes<HTMLDivElement>
> = React.forwardRef<React.ElementRef<typeof ProgressPrimitive.Root>, ProgressProps>(
  ({ className, variant, value, ...props }, ref) => (
    <ProgressPrimitive.Root
      ref={ref}
      value={value}
      className={cn(
        'bg-surface-tertiary dir-rtl:-scale-x-100 relative h-2 w-full overflow-hidden rounded-full',
        className,
      )}
      {...props}
    >
      {/* Parked outside the track, an empty fill still bleeds into its first pixel when the
       * width has a fraction. The visibility transition lets an emptying fill slide out first. */}
      <ProgressPrimitive.Indicator
        className={cn(progressIndicatorVariants({ variant }), !value && 'invisible')}
        style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
      />
    </ProgressPrimitive.Root>
  ),
);
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };
