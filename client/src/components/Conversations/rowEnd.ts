import { cn } from '~/utils';

/**
 * The actions at the end of a narrow row. At rest nothing holds their place, so the title has the
 * row's full width. On hover, on focus and while their menu is open they lie over the row's end, on
 * its own fill, which fades in over the title: the text never moves. Where a pointer is coarse they
 * are always there, beside the title.
 */
export const rowEndClasses = ({
  isSelected = false,
  isOpen = false,
}: {
  /** The row has the fill of the open chat. */
  isSelected?: boolean;
  isOpen?: boolean;
} = {}) =>
  cn(
    'relative z-10 flex shrink-0 items-center self-stretch pe-1',
    'no-touch:absolute no-touch:inset-y-0 no-touch:inset-e-0 no-touch:rounded-e-lg no-touch:bg-gradient-to-l no-touch:from-60% no-touch:to-transparent no-touch:ps-6 no-touch:rtl:bg-gradient-to-r',
    isSelected ? 'no-touch:from-surface-nav-selected' : 'no-touch:from-surface-nav-hover',
    !isOpen &&
      'no-touch:pointer-events-none no-touch:opacity-0 no-touch:transition-opacity no-touch:duration-150 no-touch:ease-out no-touch:group-focus-within:pointer-events-auto no-touch:group-focus-within:opacity-100 no-touch:group-hover:pointer-events-auto no-touch:group-hover:opacity-100 motion-reduce:transition-none',
  );
