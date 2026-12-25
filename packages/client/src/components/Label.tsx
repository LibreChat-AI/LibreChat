import * as React from 'react';
import * as LabelPrimitive from '@radix-ui/react-label';
import { ClassProp } from 'class-variance-authority/types';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn, peerDisabledInkClasses } from '~/utils';

type LabelVariantOptions =
  | ({
      variant?: 'default' | 'field' | 'secondary' | 'option' | 'section' | 'row' | null | undefined;
    } & ClassProp)
  | undefined;

/**
 * Typography only, so a non-label element that heads a settings row can reuse a
 * variant without inheriting the label's block layout. Each variant carries its
 * own size, leading and color rather than overriding a shared base: the raw
 * recipe output is not merged for those consumers, and a font size declared
 * after `leading-none` would drop it.
 */
const labelVariants: (props?: LabelVariantOptions) => string = cva('', {
  variants: {
    variant: {
      /** Size, leading and weight are the theme's label roles: `text-sm`, leading 1 and the
       *  surrounding weight by default. */
      default:
        'text-(length:--theme-label-size) leading-(--theme-label-leading) font-theme-label text-text-primary',
      /** The name of a field in a dialog or form: medium weight at the line height of body text.
       *  The name of a choice beside its checkbox keeps the default. */
      field:
        'text-(length:--theme-label-size) leading-(--theme-text-sm-leading) font-medium text-text-primary',
      /** The default metrics in the secondary ink, for a label that annotates rather than names. */
      secondary:
        'text-(length:--theme-label-size) leading-(--theme-label-leading) font-theme-label text-text-secondary',
      /** The secondary metrics rising to the primary ink under the pointer, for the label of a
       *  checkbox or radio that is itself a click target for its control. */
      option:
        'text-(length:--theme-label-size) leading-(--theme-label-leading) font-theme-label text-text-secondary hover:text-text-primary',
      /** The name of a settings row: the theme's label size and weight, at the line height of body
       *  text (the theme's small-text leading, 20 over 14 by default), so every row reads alike
       *  whichever primitive heads it instead of sitting at a form label's leading of 1. */
      row: 'text-(length:--theme-label-size) leading-(--theme-text-sm-leading) font-theme-label text-text-primary',
      /** Eyebrow above a field or settings group. */
      section: 'text-[11px] font-medium uppercase tracking-wide text-text-secondary',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
});

const Label: React.ForwardRefExoticComponent<
  Omit<LabelPrimitive.LabelProps & React.RefAttributes<HTMLLabelElement>, 'ref'> & {
    className?: string;
  } & VariantProps<typeof labelVariants> &
    React.RefAttributes<HTMLLabelElement>
> = React.forwardRef<
  React.ElementRef<typeof LabelPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof LabelPrimitive.Root> & {
    className?: string;
  } & VariantProps<typeof labelVariants>
>(({ className = '', variant, ...props }, ref) => (
  <LabelPrimitive.Root
    ref={ref}
    {...props}
    {...{
      className: cn(
        'block w-full wrap-anywhere peer-disabled:cursor-not-allowed peer-disabled:opacity-70',
        peerDisabledInkClasses,
        labelVariants({ variant }),
        className,
      ),
    }}
  />
));
Label.displayName = LabelPrimitive.Root.displayName;

export { Label, labelVariants };
