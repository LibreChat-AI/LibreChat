import {
  useMemo,
  useState,
  useRef,
  memo,
  useEffect,
  useLayoutEffect,
  MemoExoticComponent,
} from 'react';
import * as Ariakit from '@ariakit/react';
import { matchSorter } from 'match-sorter';
import { Search, ChevronDown } from 'lucide-react';
import { SelectRenderer } from '@ariakit/react-components/select/select-renderer';
import type { OptionWithIcon } from '~/common';
import { useDialogDepth, usePopoverZIndex } from './OriginalDialog';
import useHeldEscape from '~/hooks/useHeldEscape';
import useRemScale from '~/hooks/useRemScale';
import useTopLayer from '~/hooks/useTopLayer';
import { fieldControl } from './Field';
import { useLocalize } from '~/hooks';
import './AnimatePopover.css';
import './Dropdown.css';
import { JSX } from 'react/jsx-runtime';
import { cn, pxToRem, resolveSide } from '~/utils';

interface ControlComboboxProps {
  selectedValue: string;
  displayValue?: string;
  items: OptionWithIcon[];
  /** Custom option content; the string label still supplies searchable text. */
  renderOption?: (item: OptionWithIcon) => React.ReactNode;
  /** Fixed virtualized row height, before UI scaling. */
  optionHeight?: number;
  setValue: (value: string) => void;
  onBlur?: React.FocusEventHandler<HTMLButtonElement>;
  ariaLabel: string;
  /** External label ID(s) for the trigger button; overrides the internal sr-only SelectLabel on the trigger while preserving the popover's accessible name. */
  ariaLabelledBy?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  ariaRequired?: boolean;
  searchPlaceholder?: string;
  /** Accessible name for the popover's search field; defaults to `searchPlaceholder`, then the localized "Search" label. */
  searchAriaLabel?: string;
  /** Optional controls beside the search field, outside the option list. */
  searchActions?: React.ReactNode;
  selectPlaceholder?: string;
  isCollapsed: boolean;
  SelectIcon?: React.ReactNode;
  containerClassName?: string;
  iconClassName?: string;
  showCarat?: boolean;
  className?: string;
  disabled?: boolean;
  iconSide?: 'left' | 'right';
  selectId?: string;
  placement?: Ariakit.SelectStoreProps['placement'];
  popoverClassName?: string;
  /** The list's edge. `medium` is for a list opening over a surface the default light edge
   *  matches, such as inside a dialog. */
  popoverEdge?: 'light' | 'medium';
  matchTriggerWidth?: boolean;
  /** Caps the entire popover, search field included, at this pixel height;
   * the option list becomes the scrolling region. Unset keeps the default
   * fixed 300px list height. */
  popoverMaxHeight?: number;
  /** Renders at most this many options while the search field is empty.
   * Typing lifts the cap so search reaches every option. */
  unsearchedLimit?: number;
  /** `field` matches the `Input` primitive so this can sit in a form row. */
  variant?: 'default' | 'field';
  gutter?: number;
  /**
   * Radix dialogs trap focus, so a portaled popover rendered outside the dialog
   * cannot receive typing in its search field. Pass `false` from inside a dialog
   * to keep the list in the dialog, and give that dialog `overflow-visible` so
   * the popover is not clipped.
   */
  portal?: boolean;
  /** Keep portaled options inside a modal without clipping its scroll region. */
  portalElement?: Ariakit.SelectPopoverProps['portalElement'];
  /** Told when the popover opens and closes, for hosts that must behave
   *  differently while it is up — e.g. a focus-trapped panel whose own Escape
   *  handler must not fire while an open popover owns the key. */
  onOpenChange?: (open: boolean) => void;
}

const ROW_HEIGHT = 36;

function ControlCombobox({
  selectedValue,
  displayValue,
  items,
  renderOption,
  optionHeight = ROW_HEIGHT,
  setValue,
  onBlur,
  ariaLabel,
  ariaLabelledBy,
  ariaInvalid,
  ariaDescribedBy,
  ariaRequired,
  searchPlaceholder,
  searchAriaLabel,
  searchActions,
  selectPlaceholder,
  containerClassName,
  isCollapsed,
  SelectIcon,
  showCarat,
  className,
  disabled,
  iconClassName,
  iconSide = 'left',
  selectId,
  placement,
  popoverClassName,
  popoverEdge = 'light',
  matchTriggerWidth = true,
  popoverMaxHeight,
  unsearchedLimit,
  variant = 'default',
  gutter = 4,
  portal = true,
  portalElement,
  onOpenChange,
}: ControlComboboxProps): JSX.Element {
  const localize = useLocalize();
  const [searchValue, setSearchValue] = useState('');
  const searchLabel =
    searchAriaLabel?.trim() || searchPlaceholder?.trim() || localize('com_ui_search');
  const remScale = useRemScale();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [buttonWidth, setButtonWidth] = useState<number | null>(null);
  const popoverWidth = isCollapsed ? '18.75rem' : (buttonWidth ?? '18.75rem');
  const popoverZIndex = usePopoverZIndex();

  const getItem = (option: OptionWithIcon) => ({
    id: `item-${option.value}`,
    value: option.value as string | undefined,
    label: option.label,
    icon: option.icon,
  });

  const combobox = Ariakit.useComboboxStore({
    defaultItems: items.map(getItem),
    resetValueOnHide: true,
    value: searchValue,
    setValue: setSearchValue,
  });

  /** Ariakit syncs the `placement` option into its store on every render, so the mirrored side
   *  has to be the option itself, or the next render (a keystroke in the search) restores it. */
  const [resolvedPlacement, setResolvedPlacement] = useState(placement);
  const select = Ariakit.useSelectStore({
    combobox,
    defaultItems: items.map(getItem),
    value: selectedValue,
    setValue,
    setOpen: onOpenChange,
    placement: resolvedPlacement,
  });
  /** Inside an `OGDialog`, the first Escape closes the list and the dialog stays open. */
  useHeldEscape(select);
  /** In a dialog the list is shown above it, not cut to the box it sits in. */
  const inDialog = useDialogDepth() > 0;
  useTopLayer(select, inDialog);

  const selectOpen = select.useState('open');
  const selectAnchor = select.useState('anchorElement');
  /** Re-resolved on each open: a language switch flips the direction without remounting. */
  useLayoutEffect(() => {
    setResolvedPlacement(placement ? resolveSide(placement, selectAnchor) : placement);
  }, [placement, selectAnchor, selectOpen]);
  useEffect(() => {
    // The select owns the popover; hiding it does not hide the combobox store.
    if (!selectOpen) {
      setSearchValue('');
    }
  }, [selectOpen]);

  const matches = useMemo(() => {
    // Nonempty strings all tie on the first key for an empty query. An empty
    // key can rank higher even beyond the cap, so check the entire list.
    const tied =
      searchValue === '' &&
      items.findIndex(
        (item) =>
          typeof item?.value !== 'string' ||
          item.value === '' ||
          typeof item.label !== 'string' ||
          item.label === '',
      ) === -1;
    const filteredItems = tied
      ? items
      : matchSorter(items, searchValue, {
          keys: ['value', 'label'],
          baseSort: (a, b) => (a.index < b.index ? -1 : 1),
        });
    const mapped = filteredItems.map(getItem);
    if (unsearchedLimit != null && searchValue.trim() === '') {
      const capped = mapped.slice(0, unsearchedLimit);
      /** The open list keeps offering the current selection: an option that
       * ranks past the cut takes the last slot instead of vanishing until the
       * user knows to search for it. */
      if (selectedValue != null && !capped.some((item) => item.value === selectedValue)) {
        const selected = mapped.find((item) => item.value === selectedValue);
        if (selected != null) {
          capped[capped.length - 1] = selected;
        }
      }
      return capped;
    }
    return mapped;
  }, [searchValue, items, unsearchedLimit, selectedValue]);

  useEffect(() => {
    const button = buttonRef.current;
    if (!button || isCollapsed) {
      return;
    }

    setButtonWidth(button.offsetWidth);

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) {
        return;
      }
      const width = entry.borderBoxSize?.[0]?.inlineSize ?? button.offsetWidth;
      if (width > 0) {
        setButtonWidth(width);
      }
    });

    observer.observe(button);
    return () => observer.disconnect();
  }, [isCollapsed]);

  const selectIconClassName = cn(
    'flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-full',
    iconClassName,
  );
  /** The gap sits between the icon and the label, whichever side of it the icon takes. */
  const optionIconClassName = cn(
    iconSide === 'right' ? 'ms-2' : 'me-2',
    'flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded-full',
    iconClassName,
  );

  return (
    <div
      className={cn(
        'flex w-full items-center justify-center px-1',
        variant === 'field' && 'px-0',
        containerClassName,
      )}
    >
      <Ariakit.SelectLabel store={select} className="sr-only">
        {ariaLabel}
      </Ariakit.SelectLabel>
      <Ariakit.Select
        ref={buttonRef}
        store={select}
        id={selectId}
        disabled={disabled}
        onBlur={onBlur}
        {...(ariaLabelledBy ? { 'aria-labelledby': ariaLabelledBy } : {})}
        aria-invalid={ariaInvalid || undefined}
        aria-describedby={ariaDescribedBy}
        aria-required={ariaRequired || undefined}
        className={cn(
          'bg-surface-secondary min-h-theme-target min-w-theme-target flex items-center justify-center gap-2 rounded-full',
          'text-text-primary hover:bg-surface-tertiary popup-open:bg-surface-tertiary',
          'border-border-control border',
          isCollapsed ? 'h-9 w-9' : 'h-9 w-full rounded-xl px-3 py-2 text-sm',
          variant === 'field' &&
            cn(fieldControl, 'hover:bg-surface-hover popup-open:bg-surface-hover justify-start'),
          className,
        )}
      >
        {SelectIcon != null && iconSide === 'left' && (
          <div className={selectIconClassName}>{SelectIcon}</div>
        )}
        {!isCollapsed && (
          <>
            <span
              className="grow truncate text-start"
              title={(displayValue != null ? displayValue : selectedValue) || undefined}
            >
              {displayValue != null
                ? displayValue || selectPlaceholder
                : selectedValue || selectPlaceholder}
            </span>
            {SelectIcon != null && iconSide === 'right' && (
              <div className={selectIconClassName}>{SelectIcon}</div>
            )}
            {showCarat && <ChevronDown className="text-text-secondary size-theme-icon shrink-0" />}
          </>
        )}
      </Ariakit.Select>
      <Ariakit.SelectPopover
        store={select}
        gutter={gutter}
        portal={portal}
        portalElement={portalElement}
        fixed={inDialog}
        wrapperProps={inDialog ? { className: 'popover-raised' } : undefined}
        className={cn(
          'bg-surface-secondary rounded-theme-menu-panel overflow-hidden border shadow-lg',
          popoverEdge === 'medium' ? 'border-border-medium' : 'border-border-light',
          popoverMaxHeight != null && 'flex flex-col',
          popoverClassName ?? 'animate-popover',
        )}
        style={{
          zIndex: popoverZIndex,
          /** `--popover-available-height` is the space Ariakit measured for this
           * placement, so a short viewport shrinks the cap instead of pushing
           * lower options offscreen; the fallback keeps the cap when the
           * variable is absent. */
          /** The preferred width is expressed in rem, so it grows with the UI scale
           *  past narrow viewports. Cap it here rather than in each caller: a
           *  min-width outranks a max-width, so the minimum has to carry the cap. */
          maxWidth: '90vw',
          maxHeight:
            popoverMaxHeight != null
              ? `min(${pxToRem(popoverMaxHeight)}, var(--popover-available-height, ${pxToRem(popoverMaxHeight)}))`
              : undefined,
          width: matchTriggerWidth ? popoverWidth : undefined,
          minWidth: matchTriggerWidth ? undefined : 'min(16rem, 90vw)',
        }}
      >
        <div className="flex shrink-0 items-center gap-2 py-1.5">
          <div className="relative min-w-0 flex-1">
            <Search
              className="text-text-primary size-theme-icon pointer-events-none absolute inset-s-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            {/* Render the label only while open so hidden closed popovers do not leak into closed-form label queries. */}
            {selectOpen && (
              <Ariakit.ComboboxLabel store={combobox} className="sr-only">
                {searchLabel}
              </Ariakit.ComboboxLabel>
            )}
            <Ariakit.Combobox
              store={combobox}
              autoSelect
              placeholder={searchPlaceholder}
              className="bg-surface-secondary text-text-primary w-full rounded-md py-2 ps-9 pe-3 text-sm focus:outline-hidden"
            />
          </div>
          {searchActions != null && <div className="shrink-0 pe-2">{searchActions}</div>}
        </div>
        <div
          className={cn(
            popoverMaxHeight != null
              ? 'min-h-0 flex-1 overflow-auto'
              : 'max-h-[18.75rem] overflow-auto',
          )}
        >
          <Ariakit.ComboboxList store={combobox}>
            <SelectRenderer
              store={select}
              items={matches}
              itemSize={optionHeight * remScale}
              overscan={5}
            >
              {({ value, icon, label, ...item }) => (
                <Ariakit.ComboboxItem
                  key={item.id}
                  {...item}
                  className={cn(
                    'flex w-full cursor-pointer items-center px-3 text-sm',
                    'text-text-primary hover:bg-surface-hover',
                    'data-[active-item]:bg-surface-hover',
                  )}
                  render={<Ariakit.SelectItem value={value} />}
                >
                  {icon != null && iconSide === 'left' && (
                    <div className={optionIconClassName}>{icon}</div>
                  )}
                  <span
                    className={cn('min-w-0 grow text-start', !renderOption && 'truncate')}
                    title={renderOption ? undefined : label}
                  >
                    {renderOption ? renderOption({ value: value ?? null, icon, label }) : label}
                  </span>
                  {icon != null && iconSide === 'right' && (
                    <div className={optionIconClassName}>{icon}</div>
                  )}
                </Ariakit.ComboboxItem>
              )}
            </SelectRenderer>
          </Ariakit.ComboboxList>
        </div>
      </Ariakit.SelectPopover>
    </div>
  );
}

const ControlComboboxMemo: MemoExoticComponent<typeof ControlCombobox> = memo(ControlCombobox);
export default ControlComboboxMemo;
