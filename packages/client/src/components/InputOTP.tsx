import * as React from 'react';
import { Minus } from 'lucide-react';
import { OTPInput, OTPInputContext, RenderProps } from 'input-otp';
import { cn, disabledWithinFillClasses, disabledWithinPartsClasses } from '~/utils';

/** `joined` draws the slots of a group as one segmented field; `boxed` draws each slot as its
 *  own box, as the sign-in code screen does. Pass the same variant to every part. */
type Variant = 'joined' | 'boxed';

const InputOTP: React.ForwardRefExoticComponent<
  (
    | Omit<
        Omit<
          React.InputHTMLAttributes<HTMLInputElement>,
          | 'value'
          | 'onChange'
          | 'maxLength'
          | 'containerClassName'
          | 'textAlign'
          | 'onComplete'
          | 'pushPasswordManagerStrategy'
          | 'pasteTransformer'
          | 'noScriptCSSFallback'
        > & {
          value?: string;
          onChange?: (newValue: string) => unknown;
          maxLength: number;
          textAlign?: 'left' | 'center' | 'right';
          onComplete?: (...args: unknown[]) => unknown;
          pushPasswordManagerStrategy?: 'increase-width' | 'none';
          pasteTransformer?: (pasted: string) => string;
          containerClassName?: string;
          noScriptCSSFallback?: string | null;
        } & {
          render: (props: RenderProps) => React.ReactNode;
          children?: never;
        } & React.RefAttributes<HTMLInputElement>,
        'ref'
      >
    | Omit<
        Omit<
          React.InputHTMLAttributes<HTMLInputElement>,
          | 'value'
          | 'onChange'
          | 'maxLength'
          | 'containerClassName'
          | 'textAlign'
          | 'onComplete'
          | 'pushPasswordManagerStrategy'
          | 'pasteTransformer'
          | 'noScriptCSSFallback'
        > & {
          value?: string;
          onChange?: (newValue: string) => unknown;
          maxLength: number;
          textAlign?: 'left' | 'center' | 'right';
          onComplete?: (...args: unknown[]) => unknown;
          pushPasswordManagerStrategy?: 'increase-width' | 'none';
          pasteTransformer?: (pasted: string) => string;
          containerClassName?: string;
          noScriptCSSFallback?: string | null;
        } & {
          render?: never;
          children: React.ReactNode;
        } & React.RefAttributes<HTMLInputElement>,
        'ref'
      >
  ) &
    React.RefAttributes<HTMLInputElement> & { variant?: Variant }
> = React.forwardRef<
  React.ElementRef<typeof OTPInput>,
  React.ComponentPropsWithoutRef<typeof OTPInput> & { variant?: Variant }
>(({ className, containerClassName, variant = 'joined', ...props }, ref) => (
  <OTPInput
    ref={ref}
    containerClassName={cn(
      'flex items-center has-[:disabled]:opacity-50',
      variant === 'boxed' ? 'max-w-full gap-4' : 'gap-2',
      disabledWithinFillClasses,
      props.disabled === true && disabledWithinPartsClasses,
      containerClassName,
    )}
    className={cn('disabled:cursor-not-allowed', className)}
    {...props}
  />
));
InputOTP.displayName = 'InputOTP';

const InputOTPGroup: React.ForwardRefExoticComponent<
  Omit<React.DetailedHTMLProps<React.HTMLAttributes<HTMLDivElement>, HTMLDivElement>, 'ref'> &
    React.RefAttributes<HTMLDivElement> & { variant?: Variant }
> = React.forwardRef<
  React.ElementRef<'div'>,
  React.ComponentPropsWithoutRef<'div'> & { variant?: Variant }
>(({ className, variant = 'joined', ...props }, ref) => (
  <div
    ref={ref}
    className={cn('flex items-center', variant === 'boxed' && 'min-w-0 gap-2', className)}
    {...props}
  />
));
InputOTPGroup.displayName = 'InputOTPGroup';

type InputOTPSlotProps = {
  index: number;
  variant?: Variant;
  /** Marks the slot as holding a rejected code. */
  invalid?: boolean;
};

const InputOTPSlot: React.ForwardRefExoticComponent<
  Omit<React.DetailedHTMLProps<React.HTMLAttributes<HTMLDivElement>, HTMLDivElement>, 'ref'> &
    InputOTPSlotProps &
    React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ElementRef<'div'>,
  React.ComponentPropsWithoutRef<'div'> & InputOTPSlotProps
>(({ index, variant = 'joined', invalid = false, className, ...props }, ref) => {
  const inputOTPContext = React.useContext(OTPInputContext);

  if (!inputOTPContext) {
    throw new Error('InputOTPSlot must be used within an OTPInput');
  }

  const { char, hasFakeCaret, isActive } = inputOTPContext.slots[index];

  return (
    <div
      ref={ref}
      className={cn(
        'border-border-control relative flex items-center justify-center shadow-xs transition-[box-shadow,border-color,background-color,color] motion-reduce:transition-none',
        variant === 'boxed'
          ? 'text-text-primary h-14 w-12 rounded-xl border text-xl'
          : 'h-11 w-11 border-y border-e text-base first:rounded-s-xl first:border-s last:rounded-e-xl',
        invalid && 'border-border-destructive',
        isActive && 'ring-focus-control z-10 ring-1',
        className,
      )}
      {...props}
    >
      {char}
      {hasFakeCaret && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="animate-caret-blink bg-text-primary h-4 w-px duration-1000 motion-reduce:animate-none" />
        </div>
      )}
    </div>
  );
});
InputOTPSlot.displayName = 'InputOTPSlot';

const InputOTPSeparator: React.ForwardRefExoticComponent<
  Omit<React.DetailedHTMLProps<React.HTMLAttributes<HTMLDivElement>, HTMLDivElement>, 'ref'> &
    React.RefAttributes<HTMLDivElement>
> = React.forwardRef<React.ElementRef<'div'>, React.ComponentPropsWithoutRef<'div'>>(
  ({ ...props }, ref) => (
    <div ref={ref} role="separator" {...props}>
      <Minus />
    </div>
  ),
);
InputOTPSeparator.displayName = 'InputOTPSeparator';

export { InputOTP, InputOTPGroup, InputOTPSlot, InputOTPSeparator };
