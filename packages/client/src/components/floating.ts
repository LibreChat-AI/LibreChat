/**
 * The floating-label field of a sign-in form: a generous corner and edge, with the label resting
 * inside the field until the field is focused or filled, then lifting onto its top edge. The
 * label is the field's `peer`, so it follows the field's placeholder and focus state in CSS.
 * Its height and corner are the `authFieldHeight` and `authControlRadius` roles; the value
 * sits 1px below the middle of that height, where the content-sized field always set it.
 * `webkit-dark-styles` keeps a browser's autofill from repainting the field.
 */
export const floatingField: string =
  'webkit-dark-styles peer h-theme-auth-field w-full rounded-theme-auth-control border px-3.5 pb-0 pt-0.5 text-text-primary transition-colors duration-200 motion-reduce:transition-none focus:border-accent-primary focus-visible:border-accent-primary';

export const floatingLabel: string =
  'absolute start-3 top-1/2 z-10 origin-[0] dir-rtl:origin-right translate-y-[calc(-50%_-_max(var(--theme-auth-field-height,2.75rem),var(--lc-field-floor,0px))_/_2)] scale-75 bg-surface-primary px-2 theme-field-fill:bg-transparent theme-field-fill:bg-linear-to-b theme-field-fill:from-transparent theme-field-fill:from-38% theme-field-fill:to-field-fill theme-field-fill:to-38% text-sm text-text-secondary-alt transition-[translate,scale,color] duration-200 peer-placeholder-shown:-translate-y-1/2 peer-placeholder-shown:scale-100 peer-focus:translate-y-[calc(-50%_-_max(var(--theme-auth-field-height,2.75rem),var(--lc-field-floor,0px))_/_2)] peer-focus:scale-75 peer-focus:text-accent-primary motion-reduce:transition-none';

export const floatingSecretButton: string =
  'size-theme-auth-field-action rounded-xl text-text-secondary-alt hover:bg-transparent hover:text-text-primary';
