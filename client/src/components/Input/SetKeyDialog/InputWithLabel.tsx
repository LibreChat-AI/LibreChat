import { forwardRef } from 'react';
import { Input, Label, SecretInput } from '@librechat/client';
import type { ChangeEvent, FC, Ref } from 'react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils/';

interface InputWithLabelProps {
  id: string;
  value: string;
  label: string;
  subLabel?: string;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  labelClassName?: string;
  inputClassName?: string;
  secret?: boolean;
  error?: string;
  ref?: Ref<HTMLInputElement>;
}

const InputWithLabel: FC<InputWithLabelProps> = forwardRef((props, ref) => {
  const {
    id,
    value,
    label,
    secret = false,
    subLabel,
    onChange,
    labelClassName = '',
    inputClassName = '',
    error,
  } = props;
  const localize = useLocalize();
  const errorId = `${id}-error`;
  return (
    <>
      <div className={cn('mt-4 flex flex-row', labelClassName)}>
        <Label htmlFor={id} className="text-start text-sm font-medium">
          {label}
        </Label>
        {subLabel && (
          <Label variant="secondary" className="mx-1 text-end text-sm">
            {subLabel}
          </Label>
        )}
        <br />
      </div>
      <div className="h-1" />
      {secret ? (
        <SecretInput
          id={id}
          data-testid={`input-${id}`}
          value={value ?? ''}
          onChange={onChange}
          ref={ref}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          autoComplete="new-password"
          data-lpignore="true"
          data-1p-ignore="true"
          controlsOnHover
          placeholder={`${localize('com_endpoint_config_value')} ${label}`}
          className={cn('flex h-10 max-h-10 w-full resize-none px-3 py-2', inputClassName)}
        />
      ) : (
        <Input
          id={id}
          data-testid={`input-${id}`}
          value={value ?? ''}
          onChange={onChange}
          ref={ref}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          placeholder={`${localize('com_endpoint_config_value')} ${label}`}
          className={cn('flex h-10 max-h-10 w-full resize-none px-3 py-2', inputClassName)}
        />
      )}
      {error && (
        <span id={errorId} role="alert" className="text-text-destructive mt-1 block text-sm">
          {error}
        </span>
      )}
    </>
  );
});

export default InputWithLabel;
