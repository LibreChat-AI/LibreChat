import * as React from 'react';
import { cva } from 'class-variance-authority';
import type { ClassProp } from 'class-variance-authority/types';
import { composerSubmitClasses } from '~/utils/composer';
import { disabledFillClasses } from '~/utils/theme';
import { cn } from '~/utils';

type IconButtonVariantProps = {
  variant?:
    | 'default'
    | 'primary'
    | 'secondary'
    | 'ghost'
    | 'row-action'
    | 'destructive'
    | 'submit'
    | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'theme' | 'touch' | null;
  shape?: 'round' | 'square' | 'control' | 'control-inset' | 'theme' | 'composer' | 'inset' | null;
};

const iconButtonVariants: (props?: IconButtonVariantProps & ClassProp) => string = cva(
  [
    'min-h-theme-target min-w-theme-target inline-flex shrink-0 items-center justify-center text-text-primary transition-colors duration-theme-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-control focus-visible:ring-offset-2 focus-visible:ring-offset-surface-primary disabled:pointer-events-none disabled:opacity-50',
    disabledFillClasses,
  ],
  {
    variants: {
      variant: {
        default:
          'bg-surface-secondary hover:bg-surface-hover hover:active:bg-surface-pressed popup-open:bg-surface-hover',
        primary:
          'bg-surface-inverted text-text-inverted hover:bg-surface-inverted-hover hover:active:bg-surface-inverted-pressed popup-open:bg-surface-inverted-hover',
        secondary:
          'border border-border-chrome bg-surface-secondary hover:bg-surface-hover hover:active:bg-surface-pressed popup-open:bg-surface-hover',
        ghost:
          'bg-transparent hover:bg-surface-hover hover:active:bg-surface-pressed popup-open:bg-surface-hover',
        /** An action inside a list row whose highlight is already `surface-hover`,
         *  so its own hover takes the active fill to stay visible on top of it. */
        'row-action': 'bg-transparent hover:bg-surface-active popup-open:bg-surface-active',
        destructive:
          'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover',
        /** The composer's submit slot: send, stop and the during-run send share it. */
        submit: cn(
          'hover:bg-surface-inverted-hover hover:active:bg-surface-inverted-pressed',
          composerSubmitClasses(),
        ),
      },
      size: {
        xs: 'size-theme-icon-button-xs',
        sm: 'size-theme-icon-button-sm',
        md: 'size-theme-control',
        lg: 'size-theme-button',
        theme: 'size-theme-control',
        /** The theme's control size, which grows to a comfortable target under a finger. */
        touch: 'size-theme-control touch:size-theme-control-touch',
      },
      shape: {
        round: 'rounded-full',
        square: 'rounded-lg',
        /** A compact control inset inside a rounded card, with a tighter inner corner. */
        inset: 'rounded-md',
        /** The theme's control corner: softer than `square`, short of the full circle of `round`. */
        control: 'rounded-theme-control',
        /** Concentric inner corner for a control nested inside a `rounded-theme-control` container. */
        'control-inset': 'rounded-theme-control-inset',
        theme: 'rounded-theme-control-round',
        /** The composer's send and stop slot, whose corner a theme sets apart from the other round controls. */
        composer: 'rounded-theme-composer-action',
      },
    },
    defaultVariants: {
      variant: 'ghost',
      size: 'md',
      shape: 'round',
    },
  },
);

export interface IconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'>,
    IconButtonVariantProps {
  label: string;
}

const IconButton: React.ForwardRefExoticComponent<
  IconButtonProps & React.RefAttributes<HTMLButtonElement>
> = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  ({ className, label, type = 'button', variant, size, shape, ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      className={cn(iconButtonVariants({ variant, size, shape, className }))}
      {...props}
    />
  ),
);

IconButton.displayName = 'IconButton';

export { IconButton, iconButtonVariants };
