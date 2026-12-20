/**
 * The floating-label field of a sign-in form: a generous corner and edge, with the label resting
 * inside the field until the field is focused or filled, then lifting to the field's top. The
 * label is the field's `peer`, so it follows the field's placeholder and focus state in CSS.
 * Its height and corner are the `authFieldHeight` and `authControlRadius` roles. A field tall
 * enough to hold both lines (3rem or more, the stock 3.25rem included) keeps the lifted label
 * inside, above a value set 6px below the middle; a theme that draws a shorter field gets the label
 * lifted onto its top edge over a centered value, since the two lines would not fit inside it.
 * The step between the two is a `clamp` of the height, so it needs no breakpoint of its own.
 * A field marked `aria-invalid` draws the destructive edge.
 * `webkit-dark-styles` keeps a browser's autofill from repainting the field.
 */
export const floatingField: string =
  'webkit-dark-styles peer h-theme-auth-field w-full rounded-theme-auth-control border px-4 pb-0 pt-[clamp(0rem,calc((max(var(--theme-auth-field-height,3.25rem),var(--lc-field-floor,0px))_-_2.75rem)_*_3),0.75rem)] text-base text-text-primary transition-colors duration-200 motion-reduce:transition-none focus:border-accent-primary focus-visible:border-accent-primary aria-invalid:border-border-destructive';

/** Lifted, it rises to the top edge of a short field, and to 1rem below that edge inside a field
 *  tall enough to hold it. */
export const floatingLabel: string =
  'absolute start-3 top-1/2 z-10 origin-[0] dir-rtl:origin-right translate-y-[calc(-50%_-_max(var(--theme-auth-field-height,3.25rem),var(--lc-field-floor,0px))_/_2_+_clamp(0rem,calc((max(var(--theme-auth-field-height,3.25rem),var(--lc-field-floor,0px))_-_2.75rem)_*_4),1rem))] scale-75 bg-surface-primary px-1 theme-field-fill:bg-transparent theme-field-fill:bg-linear-to-b theme-field-fill:from-transparent theme-field-fill:from-38% theme-field-fill:to-field-fill theme-field-fill:to-38% text-base text-text-secondary-alt transition-[translate,scale,color] duration-200 peer-placeholder-shown:-translate-y-1/2 peer-placeholder-shown:scale-100 peer-focus:translate-y-[calc(-50%_-_max(var(--theme-auth-field-height,3.25rem),var(--lc-field-floor,0px))_/_2_+_clamp(0rem,calc((max(var(--theme-auth-field-height,3.25rem),var(--lc-field-floor,0px))_-_2.75rem)_*_4),1rem))] peer-focus:scale-75 peer-focus:text-accent-primary motion-reduce:transition-none';

export const floatingSecretButton: string =
  'size-theme-auth-field-action rounded-xl text-text-secondary-alt hover:bg-transparent hover:text-text-primary';
