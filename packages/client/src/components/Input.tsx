import * as React from 'react';
import { fieldControl, fieldEmbedded, fieldFlush, fieldInvalid } from './Field';
import { floatingField } from './floating';
import { cn } from '~/utils';
import './Field.css';

/** `title` edits a heading in place, so the field takes the heading's type scale. `inline` shares
 *  a row with icon Buttons, so it takes their height role and the row stays one height when a
 *  theme sizes fields and buttons apart. `floating` is the sign-in form field whose label rests
 *  inside it and lifts on focus. `flush` draws no border or ring because the surrounding frame owns
 *  the indicator, and `embedded` fills a list or popover row edge to edge. `seated` leaves room at
 *  its end for one icon Button drawn inside the field, which a phone draws larger, and `seated-new` is
 *  the free place after such fields, dashed until it is focused or filled. `tray` keeps the
 *  outline visible on a tray's secondary fill. `code` sets a name a machine reads, such as a
 *  variable. */
export const INPUT_VARIANTS: Record<
  | 'default'
  | 'inline'
  | 'title'
  | 'title-sm'
  | 'floating'
  | 'flush'
  | 'embedded'
  | 'seated'
  | 'seated-new'
  | 'tray'
  | 'code',
  string
> = {
  default: '',
  inline: 'h-theme-button',
  title: 'h-theme-field-lg text-2xl font-semibold tracking-tight',
  'title-sm': 'text-base font-semibold tracking-tight',
  floating: floatingField,
  flush: fieldFlush,
  embedded: fieldEmbedded,
  seated: 'pe-10 max-md:pe-12',
  'seated-new': 'pe-10 max-md:pe-12 placeholder-shown:not-focus:border-dashed',
  /* The stock dark palette draws `border-control` in the tray's own secondary fill; `border-medium`
   * stays visible there, and high contrast palettes hold it to 3:1 on that fill too. */
  tray: 'lc-field-tray border-border-medium',
  code: 'font-mono',
};

export type InputProps = React.InputHTMLAttributes<HTMLInputElement> & {
  colorTransition?: boolean;
  variant?: keyof typeof INPUT_VARIANTS;
};

const Input: React.ForwardRefExoticComponent<InputProps & React.RefAttributes<HTMLInputElement>> =
  React.forwardRef<HTMLInputElement, InputProps>(
    ({ className, colorTransition, variant = 'default', ...props }, ref) => {
      return (
        <input
          className={cn(
            fieldControl,
            'ring-offset-surface-primary',
            fieldInvalid,
            INPUT_VARIANTS[variant],
            colorTransition && 'transition-colors',
            className ?? '',
          )}
          ref={ref}
          placeholder={variant === 'floating' ? ' ' : undefined}
          {...props}
        />
      );
    },
  );

Input.displayName = 'Input';

export { Input };
