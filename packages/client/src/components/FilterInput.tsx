import * as React from 'react';
import { Search, X } from 'lucide-react';
import { cn, disabledFillClasses } from '~/utils';
import ResultsStatus from './ResultsStatus';
import { useLocalize } from '~/hooks';
import { Button } from './Button';

export interface FilterInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'placeholder' | 'size'> {
  /** What the field searches, shown as its placeholder and used as its accessible name. */
  label: string;
  /** Unique identifier for the input. */
  inputId: string;
  /** Container className for custom styling */
  containerClassName?: string;
  /** A filled field has no border. A transparent field keeps the control border on any panel. */
  surface?: 'primary' | 'presentation' | 'dialog' | 'filled' | 'transparent';
  /** Runs instead of emptying the field through its own `onChange`, for a caller that has
   *  more to reset than the text, such as a debounced query. */
  onClear?: () => void;
  /** `default` matches a default-size button, for a field that shares a row with them, such as
   *  a page header. */
  size?: 'sm' | 'default';
  /** How many entries the typed search left, told to a screen reader once typing settles.
   *  Leave undefined while the results are still loading. */
  resultCount?: number;
  /** `resultCount` is only what has loaded so far, with more pages to come. */
  hasMoreResults?: boolean;
}

/**
 * The one search field: a magnifier, the thing it searches as the placeholder, and, once
 * something is typed, a clear button. Escape clears it too.
 *
 * Clearing goes through the field's own `onChange` by default, so every caller gets it
 * without wiring: the value is set the way typing would set it, and React reports it.
 *
 * @example
 * <FilterInput
 *   inputId="bookmarks-filter"
 *   label={localize('com_ui_bookmarks_filter')}
 *   value={searchQuery}
 *   onChange={(e) => setSearchQuery(e.target.value)}
 * />
 */
const SURFACE_CLASSES: Record<NonNullable<FilterInputProps['surface']>, string> = {
  primary: 'bg-surface-primary-alt',
  presentation: 'bg-presentation',
  dialog: 'bg-surface-dialog',
  filled: 'bg-surface-secondary',
  transparent: 'bg-transparent',
};

/** Sets an input's value as typing would, so React's `onChange` fires for it. */
function setNativeValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const FilterInput: React.ForwardRefExoticComponent<
  FilterInputProps & React.RefAttributes<HTMLInputElement>
> = React.forwardRef<HTMLInputElement, FilterInputProps>(
  (
    {
      className,
      label,
      inputId,
      containerClassName,
      surface = 'primary',
      onClear,
      onKeyDown,
      size = 'sm',
      resultCount,
      hasMoreResults = false,
      ...props
    },
    ref,
  ) => {
    const localize = useLocalize();
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    const setRefs = (node: HTMLInputElement | null) => {
      innerRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref != null) {
        ref.current = node;
      }
    };
    const hasValue = props.value != null && String(props.value) !== '';

    const clear = () => {
      const input = innerRef.current;
      if (onClear) {
        onClear();
      } else if (input) {
        setNativeValue(input, '');
      }
      input?.focus();
    };

    return (
      <div
        className={cn(
          'relative flex items-center rounded-lg',
          SURFACE_CLASSES[surface],
          surface !== 'transparent' && 'theme-field-fill:bg-field-fill',
          containerClassName,
        )}
      >
        <Search
          className="text-text-secondary pointer-events-none absolute inset-s-3 size-4"
          aria-hidden="true"
        />
        <input
          id={inputId}
          ref={setRefs}
          type="text"
          placeholder={label}
          aria-label={label}
          autoComplete="off"
          spellCheck={false}
          className={cn(
            'border-border-control text-text-primary ring-offset-surface-primary placeholder:text-text-secondary flex w-full rounded-lg border bg-transparent py-2 ps-9 pe-9 text-sm transition-[border-color,box-shadow,background-color] duration-150 ease-(--resize-ease) focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
            size === 'default' ? 'h-theme-button' : 'h-theme-button-sm',
            disabledFillClasses,
            surface === 'filled' && 'border-transparent',
            className,
          )}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (event.key === 'Escape' && hasValue && !event.defaultPrevented) {
              /* Escape empties the field first; only an empty field lets it go on to close
                 whatever the field sits in. */
              event.preventDefault();
              event.stopPropagation();
              clear();
            }
          }}
          {...props}
        />
        {hasValue && !props.disabled && (
          <Button
            type="button"
            variant="quiet"
            size="icon-xs"
            /* Inset as far from the end as from the top and bottom, with the field's radius
               less that inset, so its hover tile nests inside the field's corner. */
            className="absolute inset-e-1 rounded-sm"
            aria-label={localize('com_ui_clear_search')}
            onClick={clear}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        )}
        <ResultsStatus
          query={String(props.value ?? '')}
          count={resultCount}
          hasMore={hasMoreResults}
        />
      </div>
    );
  },
);

FilterInput.displayName = 'FilterInput';

export { FilterInput };
