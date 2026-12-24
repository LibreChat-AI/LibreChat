import React, { useRef, useState } from 'react';
import { Check, Search } from 'lucide-react';
import {
  Select,
  SelectArrow,
  SelectItem,
  SelectItemCheck,
  SelectLabel,
  SelectList,
  SelectPopover,
  SelectProvider,
  useSelectStore,
} from '@ariakit/react';
import EmptyState from './EmptyState';
import './AnimatePopover.css';
import { JSX } from 'react/jsx-runtime';
import { useDialogDepth, usePopoverZIndex } from './OriginalDialog';
import useHeldEscape from '~/hooks/useHeldEscape';
import { cn, disabledFillClasses } from '~/utils';
import { labelVariants } from './Label';
import { fieldControl } from './Field';

type MultiSelectItem<T extends string> = T | { label: string; value: T };

function getItemValue<T extends string>(item: MultiSelectItem<T>): T {
  return typeof item === 'string' ? item : item.value;
}

function getItemLabel<T extends string>(item: MultiSelectItem<T>): string {
  return typeof item === 'string' ? item : item.label;
}

interface MultiSelectProps<T extends string> {
  items: MultiSelectItem<T>[];
  label?: string;
  placeholder?: string;
  onSelectedValuesChange?: (values: T[]) => void;
  renderSelectedValues?: (
    values: T[],
    placeholder?: string,
    items?: MultiSelectItem<T>[],
  ) => React.ReactNode;
  className?: string;
  itemClassName?: string;
  labelClassName?: string;
  selectClassName?: string;
  selectIcon?: React.ReactNode;
  popoverClassName?: string;
  /** `widget` paints the popover in the dashboard widget surface (`chart-widget-surface`), for a
   *  picker that opens over chart widgets; `default` keeps the shared menu surface. */
  surface?: 'default' | 'widget';
  /** `field` matches the `Input` primitive and its secondary label, so this can sit in a form row. */
  variant?: 'default' | 'field';
  selectItemsClassName?: string;
  selectedValues: T[];
  setSelectedValues: (values: T[]) => void;
  renderItemContent?: (
    value: T,
    defaultContent: React.ReactNode,
    isSelected: boolean,
  ) => React.ReactNode;
  popoverHeader?: React.ReactNode;
  searchPlaceholder?: string;
  searchEmptyText?: string;
  disabled?: boolean;
  showSelectedValues?: boolean;
  showItemCheckboxes?: boolean;
  onOpenChange?: (open: boolean) => void;
}

function defaultRender<T extends string>(
  values: T[],
  placeholder?: string,
  items?: MultiSelectItem<T>[],
) {
  if (values.length === 0) {
    return placeholder || 'Select...';
  }
  if (values.length === 1) {
    // Find the item to get its label
    if (items) {
      const item = items.find((item) => getItemValue(item) === values[0]);
      if (item) {
        return getItemLabel(item);
      }
    }
    return values[0];
  }
  return `${values.length} items selected`;
}

export default function MultiSelect<T extends string>({
  items,
  label,
  placeholder = 'Select...',
  onSelectedValuesChange,
  renderSelectedValues = defaultRender,
  className,
  selectIcon,
  itemClassName,
  labelClassName,
  selectClassName,
  popoverClassName,
  surface = 'default',
  variant = 'default',
  selectItemsClassName,
  selectedValues = [],
  setSelectedValues,
  renderItemContent,
  popoverHeader,
  searchPlaceholder,
  searchEmptyText,
  disabled = false,
  showSelectedValues = false,
  showItemCheckboxes = false,
  onOpenChange,
}: MultiSelectProps<T>): JSX.Element {
  const selectRef = useRef<HTMLButtonElement>(null);
  const inDialog = useDialogDepth() > 0;
  const popoverZIndex = usePopoverZIndex();
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [search, setSearch] = useState('');
  const visibleItems = items.filter((item) =>
    getItemLabel(item).toLowerCase().includes(search.trim().toLowerCase()),
  );

  const handleValueChange = (values: T[]) => {
    setSelectedValues(values);
    if (onSelectedValuesChange) {
      onSelectedValuesChange(values);
    }
  };

  const handleOpenChange = (open: boolean) => {
    setIsPopoverOpen(open);
    if (!open) {
      setSearch('');
    }
    if (onOpenChange) {
      onOpenChange(open);
    }
  };

  const select = useSelectStore({
    value: selectedValues,
    setValue: handleValueChange,
    open: isPopoverOpen,
    setOpen: handleOpenChange,
  });
  /** Inside an `OGDialog`, the first Escape closes the list and the dialog stays open. */
  useHeldEscape(select);

  return (
    <div className={className}>
      <SelectProvider store={select}>
        {label && (
          <SelectLabel
            className={cn(
              variant === 'field'
                ? cn(labelVariants({ variant: 'secondary' }), 'mb-1.5 block')
                : 'text-text-primary mb-1 block text-sm',
              labelClassName,
            )}
          >
            {label}
          </SelectLabel>
        )}
        <Select
          ref={selectRef}
          disabled={disabled}
          data-state={isPopoverOpen ? 'open' : 'closed'}
          className={cn(
            'flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm',
            'bg-surface-tertiary text-text-primary hover:bg-surface-hover popup-open:bg-surface-hover shadow-xs hover:cursor-pointer',
            'disabled:hover:bg-surface-tertiary disabled:cursor-not-allowed disabled:opacity-60',
            disabledFillClasses,
            'focus-visible:ring-focus-control outline-hidden focus-visible:ring-2 focus-visible:outline-hidden',
            variant === 'field' &&
              cn(
                fieldControl,
                'hover:bg-surface-hover popup-open:bg-surface-hover shadow-none disabled:hover:bg-transparent',
              ),
            selectClassName,
            selectedValues.length > 0 && selectItemsClassName != null && selectItemsClassName,
          )}
          onChange={(e) => e.stopPropagation()}
        >
          {selectIcon && <span>{selectIcon as React.JSX.Element}</span>}
          <span className={cn('me-auto truncate', !showSelectedValues && 'hidden md:block')}>
            {renderSelectedValues(selectedValues, placeholder, items)}
          </span>
          <SelectArrow
            className={cn(
              'ms-1 stroke-1 text-base opacity-75 transition-transform duration-300',
              !showSelectedValues && 'hidden md:block',
              isPopoverOpen && 'rotate-180',
            )}
          />
        </Select>
        <SelectPopover
          role="dialog"
          aria-label={label || placeholder}
          gutter={4}
          sameWidth
          /* A dialog traps focus inside its own DOM, so it takes focus back from a list portaled
             out of it. Inside one the list renders in place, as `Dropdown` does. */
          modal={!inDialog}
          style={{ zIndex: inDialog ? popoverZIndex : undefined }}
          unmountOnHide
          finalFocus={selectRef}
          className={cn(
            'animate-popover z-40 flex max-h-[18.75rem]',
            'rounded-theme-menu-panel flex-col overflow-auto overscroll-contain',
            'bg-surface-secondary text-text-primary px-1.5 py-1 shadow-lg',
            'border-border-light border',
            'outline-hidden',
            surface === 'widget' && 'bg-chart-widget-surface',
            popoverClassName,
          )}
        >
          <div className="shrink-0">
            {searchPlaceholder && (
              <div className="border-border-light flex items-center gap-2 border-b px-4 py-2">
                <Search aria-hidden="true" className="text-text-secondary size-4 shrink-0" />
                <input
                  aria-label={searchPlaceholder}
                  placeholder={searchPlaceholder}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className="focus-visible:ring-focus-control min-w-0 flex-1 bg-transparent text-sm outline-hidden focus-visible:ring-2"
                />
              </div>
            )}
            {popoverHeader}
          </div>
          <SelectList className="min-h-0 overflow-y-auto overscroll-contain">
            {visibleItems.map((item) => {
              const value = getItemValue(item);
              const label = getItemLabel(item);
              const isCurrentItemSelected = selectedValues.includes(value);
              const defaultContent = (
                <>
                  {showItemCheckboxes ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'border-border-xheavy flex size-4 shrink-0 items-center justify-center rounded-sm border',
                        isCurrentItemSelected && 'bg-surface-inverted text-text-inverted',
                      )}
                    >
                      {isCurrentItemSelected && <Check className="size-3.5" strokeWidth={2} />}
                    </span>
                  ) : (
                    <SelectItemCheck className="text-text-primary me-0.5" />
                  )}
                  <span className="truncate">{label}</span>
                </>
              );
              return (
                <SelectItem
                  key={value}
                  value={value}
                  aria-label={label}
                  className={cn(
                    'flex items-center gap-2 rounded-lg px-2 py-1.5 hover:cursor-pointer',
                    'scroll-m-1 outline-hidden transition-colors',
                    'hover:bg-surface-hover',
                    'data-[active-item]:bg-surface-active',
                    'w-full min-w-0 text-sm',
                    itemClassName,
                  )}
                >
                  {renderItemContent
                    ? (renderItemContent(
                        value,
                        defaultContent,
                        isCurrentItemSelected,
                      ) as React.JSX.Element)
                    : (defaultContent as React.JSX.Element)}
                </SelectItem>
              );
            })}
          </SelectList>
          {visibleItems.length === 0 && searchEmptyText && (
            <div role="status">
              <EmptyState icon={Search} title={searchEmptyText} />
            </div>
          )}
        </SelectPopover>
      </SelectProvider>
    </div>
  );
}
