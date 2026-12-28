import * as React from 'react';
import { useId, useState, useCallback } from 'react';
import { Eye, EyeOff, Copy, Check } from 'lucide';
import { floatingLabel, floatingSecretButton } from './floating';
import { cn, disabledInkClasses } from '~/utils';
import { TooltipAnchor } from './Tooltip';
import { MorphIcon } from './MorphIcon';
import { useLocalize } from '~/hooks';
import './Field.css';
import { fieldControl, fieldInvalid } from './Field';
import { INPUT_VARIANTS } from './Input';

export interface SecretInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  colorTransition?: boolean;
  /** Follows the `Input` variants; `floating` is the sign-in form field whose label rests inside it. */
  variant?: keyof typeof INPUT_VARIANTS;
  /** Show the built-in copy button */
  showCopy?: boolean;
  /** Custom copy control rendered inside the input, in place of the built-in one */
  copyButton?: React.ReactNode;
  /** Callback when value is copied */
  onCopy?: () => void;
  /** Duration in ms to show checkmark after copy (default: 2000) */
  copyFeedbackDuration?: number;
  label?: React.ReactNode;
  labelClassName?: string;
  containerClassName?: string;
  controlsClassName?: string;
  buttonClassName?: string;
  controlsOnHover?: boolean;
  /**
   * A value is already stored but never sent to the client. While the field is still empty it
   * shows a masked placeholder and cannot be revealed; the first edit clears it, so the field
   * holds only what was typed.
   */
  saved?: boolean;
  /** The screen reader hint for a stored value (default: "Saved"). */
  savedLabel?: string;
}

const SecretInput: React.ForwardRefExoticComponent<
  SecretInputProps & React.RefAttributes<HTMLInputElement>
> = React.forwardRef<HTMLInputElement, SecretInputProps>(
  (
    {
      id,
      label,
      className,
      variant = 'default',
      colorTransition,
      showCopy = false,
      copyButton,
      labelClassName,
      containerClassName,
      controlsClassName,
      buttonClassName,
      controlsOnHover = false,
      onCopy,
      copyFeedbackDuration = 2000,
      disabled,
      value,
      saved = false,
      savedLabel = 'Saved',
      onChange,
      onKeyDown,
      ...props
    },
    ref,
  ) => {
    const localize = useLocalize();
    const isFloating = variant === 'floating';
    const hintId = useId();
    const [isVisible, setIsVisible] = useState(false);
    const [edited, setEdited] = useState(false);
    const masked = saved && !edited && (value == null || value === '');
    const [isCopied, setIsCopied] = useState(false);

    const copyLabel = localize(isCopied ? 'com_ui_copied' : 'com_ui_copy_to_clipboard');
    const secretLabel = localize(isVisible ? 'com_ui_hide_secret' : 'com_ui_show_secret');

    const toggleVisibility = useCallback(() => {
      setIsVisible((prev) => !prev);
    }, []);

    const handleCopy = useCallback(async () => {
      if (isCopied || disabled) {
        return;
      }

      const textToCopy = typeof value === 'string' ? value : '';
      if (!textToCopy) {
        return;
      }

      try {
        await navigator.clipboard.writeText(textToCopy);
        setIsCopied(true);
        onCopy?.();

        setTimeout(() => {
          setIsCopied(false);
        }, copyFeedbackDuration);
      } catch (err) {
        console.error('Failed to copy:', err);
      }
    }, [value, isCopied, disabled, onCopy, copyFeedbackDuration]);

    return (
      <div className={cn('group/secret-input relative', containerClassName)}>
        <input
          id={id}
          type={isVisible ? 'text' : 'password'}
          className={cn(
            fieldControl,
            colorTransition && 'transition-colors',
            fieldInvalid,
            INPUT_VARIANTS[variant],
            className ?? '',
            copyButton != null || showCopy ? 'pe-20' : 'pe-11',
          )}
          ref={ref}
          disabled={disabled}
          value={value}
          autoComplete="off"
          placeholder={isFloating ? ' ' : undefined}
          spellCheck={false}
          {...props}
          /** Tells the field from others also while its value is shown. */
          data-secret=""
          aria-describedby={
            masked
              ? [hintId, props['aria-describedby']].filter(Boolean).join(' ')
              : props['aria-describedby']
          }
          onChange={(event) => {
            setEdited(true);
            onChange?.(event);
          }}
          onKeyDown={(event) => {
            /** Deleting the placeholder clears it, as typing over it does. */
            if (masked && (event.key === 'Backspace' || event.key === 'Delete')) setEdited(true);
            onKeyDown?.(event);
          }}
        />
        {masked && (
          <>
            <span
              aria-hidden="true"
              className="text-field-text pointer-events-none absolute inset-y-0 start-3 flex items-center text-sm tracking-widest select-none"
            >
              ••••••••••••
            </span>
            <span id={hintId} className="sr-only">
              {savedLabel}
            </span>
          </>
        )}
        {label != null && (
          <label htmlFor={id} className={cn(isFloating && floatingLabel, labelClassName)}>
            {label}
          </label>
        )}
        <div
          className={cn(
            'pointer-events-none absolute inset-y-0 inset-e-1.5 flex items-center gap-0.5 [&_button]:pointer-events-auto',
            isFloating && 'inset-e-2',
            controlsOnHover &&
              'opacity-0 transition-opacity duration-150 group-focus-within/secret-input:opacity-100 group-hover/secret-input:opacity-100',
            controlsClassName,
          )}
        >
          {copyButton}
          {showCopy && copyButton == null && (
            <TooltipAnchor
              description={copyLabel}
              render={
                <button
                  type="button"
                  onClick={handleCopy}
                  disabled={disabled || !value}
                  className={cn(
                    'text-text-secondary focus-visible:ring-focus-control inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-hidden [&>svg]:block',
                    disabled || !value
                      ? 'cursor-not-allowed opacity-50'
                      : 'hover:bg-surface-hover hover:text-text-primary',
                    disabledInkClasses,
                    isFloating && floatingSecretButton,
                    buttonClassName,
                  )}
                  aria-label={copyLabel}
                >
                  <MorphIcon icon={isCopied ? Check : Copy} className="size-4" />
                </button>
              }
            />
          )}
          <TooltipAnchor
            description={secretLabel}
            render={
              <button
                type="button"
                onClick={toggleVisibility}
                disabled={disabled || masked}
                className={cn(
                  'text-text-secondary focus-visible:ring-focus-control inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-hidden [&>svg]:block',
                  disabled || masked
                    ? 'cursor-not-allowed opacity-50'
                    : 'hover:bg-surface-hover hover:text-text-primary',
                  disabledInkClasses,
                  isFloating && floatingSecretButton,
                  buttonClassName,
                )}
                aria-label={secretLabel}
              >
                <MorphIcon icon={isVisible ? EyeOff : Eye} className="size-4" />
              </button>
            }
          />
        </div>
      </div>
    );
  },
);

SecretInput.displayName = 'SecretInput';

export { SecretInput };
