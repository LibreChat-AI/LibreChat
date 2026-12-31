import * as React from 'react';
import * as SliderPrimitive from '@radix-ui/react-slider';
import { cn, disabledFillClasses } from '~/utils';

const looks = {
  default: {
    track: 'h-2 bg-surface-tertiary',
    range: 'bg-surface-inverted',
    thumb:
      'h-5 w-5 border-2 border-surface-inverted bg-surface-inverted after:absolute after:inset-0 after:m-auto after:size-1.5 after:rounded-full after:bg-text-inverted',
  },
  /** Thin and in the first chart color, for a value inside a drawing. */
  chart: {
    track: 'h-1 bg-border-medium',
    range: 'bg-series-1',
    thumb: 'size-4 bg-series-1 after:absolute after:-inset-2',
  },
} as const;

type SliderProps = React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root> & {
  className?: string;
  look?: keyof typeof looks;
  onDoubleClick?: () => void;
  'aria-describedby'?: string;
  'aria-valuetext'?: string;
} & (
    | { 'aria-label': string; 'aria-labelledby'?: never }
    | { 'aria-labelledby': string; 'aria-label'?: never }
    | { 'aria-label': string; 'aria-labelledby': string }
  );

const Slider: React.ForwardRefExoticComponent<SliderProps & React.RefAttributes<HTMLSpanElement>> =
  React.forwardRef<React.ElementRef<typeof SliderPrimitive.Root>, SliderProps>(
    (
      {
        className,
        look = 'default',
        onDoubleClick,
        'aria-labelledby': ariaLabelledBy,
        'aria-label': ariaLabel,
        'aria-describedby': ariaDescribedBy,
        'aria-valuetext': ariaValueText,
        ...props
      },
      ref,
    ) => (
      <SliderPrimitive.Root
        ref={ref}
        {...props}
        {...{
          className: cn(
            'relative flex w-full cursor-pointer touch-none select-none items-center',
            className,
          ),
          onDoubleClick,
        }}
      >
        <SliderPrimitive.Track
          {...{
            className: cn('relative w-full grow overflow-hidden rounded-full', looks[look].track),
          }}
        >
          <SliderPrimitive.Range {...{ className: cn('absolute h-full', looks[look].range) }} />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          {...{
            className: cn(
              'relative block rounded-full ring-offset-surface-primary transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-control focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50',
              looks[look].thumb,
              disabledFillClasses,
            ),
            'aria-labelledby': ariaLabelledBy,
            'aria-label': ariaLabel,
            'aria-describedby': ariaDescribedBy,
            'aria-valuetext': ariaValueText,
          }}
        />
      </SliderPrimitive.Root>
    ),
  );
Slider.displayName = SliderPrimitive.Root.displayName;

export { Slider };
