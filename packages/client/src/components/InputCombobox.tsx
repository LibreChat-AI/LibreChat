import React from 'react';
import * as Ariakit from '@ariakit/react';
import type { OptionWithIcon } from '~/common';
import useHeldEscape from '~/hooks/useHeldEscape';
import { cn } from '~/utils';
import './AnimatePopover.css';

type ComboboxProps = {
  label?: string;
  placeholder?: string;
  options: OptionWithIcon[] | string[];
  className?: string;
  labelClassName?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur: () => void;
};

export const InputCombobox: React.FC<ComboboxProps> = ({
  label,
  labelClassName,
  placeholder = 'Select an option',
  options,
  className,
  value,
  onChange,
  onBlur,
}) => {
  const isOptionObject = (option: unknown): option is OptionWithIcon => {
    return option != null && typeof option === 'object' && 'value' in option;
  };

  const [isOpen, setIsOpen] = React.useState(false);
  const [inputValue, setInputValue] = React.useState(value);
  const [isKeyboardFocus, setIsKeyboardFocus] = React.useState(false);

  React.useEffect(() => {
    setInputValue(value);
  }, [value]);

  const handleChange = (newValue: string) => {
    setInputValue(newValue);
    onChange(newValue);
  };

  /** The list opens on keyboard focus only, so the store follows `isOpen` and only closes. */
  const combobox = Ariakit.useComboboxStore({
    value: inputValue,
    setValue: handleChange,
    open: isOpen,
    setOpen: (open) => {
      if (!open) {
        setIsOpen(false);
      }
    },
  });
  /** Inside an `OGDialog`, the first Escape closes the list and the dialog stays open. */
  useHeldEscape(combobox);

  return (
    <Ariakit.ComboboxProvider store={combobox}>
      {label != null && (
        <Ariakit.ComboboxLabel
          className={cn('text-text-primary mb-2 block text-sm font-medium', labelClassName ?? '')}
        >
          {label}
        </Ariakit.ComboboxLabel>
      )}
      <div
        className={cn('relative', isKeyboardFocus ? 'ring-focus-control rounded-md ring-2' : '')}
      >
        <Ariakit.Combobox
          placeholder={placeholder}
          className={cn(
            'border-border-light bg-surface-primary h-10 w-full rounded-md border px-3 py-2 text-sm',
            'placeholder-text-secondary hover:bg-surface-hover',
            'focus:outline-hidden',
            className,
          )}
          onChange={(event) => handleChange(event.target.value)}
          onBlur={() => {
            setIsKeyboardFocus(false);
            onBlur();
          }}
          onFocusVisible={() => {
            setIsKeyboardFocus(true);
            setIsOpen(true);
          }}
          onMouseDown={() => {
            setIsKeyboardFocus(false);
          }}
        />
      </div>
      <Ariakit.ComboboxPopover
        gutter={4}
        sameWidth
        className="animate-popover bg-surface-primary rounded-theme-combobox z-50 max-h-60 w-full overflow-auto p-2 shadow-lg"
      >
        {options.map((option: string | OptionWithIcon, index: number) => (
          <Ariakit.ComboboxItem
            key={index}
            className={cn(
              'rounded-theme-combobox-item relative flex cursor-default items-center px-2 py-1.5 text-sm outline-hidden select-none',
              'hover:bg-surface-tertiary hover:text-text-primary cursor-pointer',
              'data-[active-item]:bg-surface-tertiary data-[active-item]:text-text-primary',
            )}
            value={isOptionObject(option) ? `${option.value ?? ''}` : option}
          >
            {isOptionObject(option) && option.icon != null && (
              <span className="me-2 shrink-0">{option.icon}</span>
            )}
            {isOptionObject(option) ? option.label : option}
          </Ariakit.ComboboxItem>
        ))}
      </Ariakit.ComboboxPopover>
    </Ariakit.ComboboxProvider>
  );
};
