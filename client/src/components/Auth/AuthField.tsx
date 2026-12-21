import { forwardRef } from 'react';
import { Input, SecretInput, floatingLabel } from '@librechat/client';
import type { InputProps } from '@librechat/client';

type Props = Omit<InputProps, 'onCopy' | 'variant' | 'placeholder' | 'type'> & {
  id: string;
  label: string;
  type?: 'text' | 'email' | 'password';
};

const AuthField = forwardRef<HTMLInputElement, Props>(
  ({ id, label, type = 'text', ...props }, ref) => {
    if (type === 'password') {
      return (
        <SecretInput
          {...props}
          ref={ref}
          id={id}
          variant="floating"
          label={label}
          labelClassName="max-w-[calc(100%-4rem)]"
        />
      );
    }

    return (
      <div className="relative w-full">
        <Input {...props} ref={ref} id={id} type={type} variant="floating" />
        <label htmlFor={id} className={floatingLabel}>
          {label}
        </label>
      </div>
    );
  },
);

AuthField.displayName = 'AuthField';

export default AuthField;
