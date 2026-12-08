import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from './InputOTP';

function ControlledOTP({ onChange }: { onChange: (value: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <InputOTP
      maxLength={6}
      value={value}
      pushPasswordManagerStrategy="none"
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
      aria-label="Verification code"
    >
      <InputOTPGroup>
        <InputOTPSlot index={0} />
        <InputOTPSlot index={1} />
        <InputOTPSlot index={2} />
      </InputOTPGroup>
      <InputOTPSeparator />
      <InputOTPGroup>
        <InputOTPSlot index={3} />
        <InputOTPSlot index={4} />
        <InputOTPSlot index={5} />
      </InputOTPGroup>
    </InputOTP>
  );
}

describe('InputOTP', () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
  });

  it('disables caret blink and slot transitions under reduced motion without using transition-all', () => {
    const onChange = jest.fn();

    const { container, unmount } = render(<ControlledOTP onChange={onChange} />);

    const input = screen.getByRole('textbox', { name: 'Verification code' });
    act(() => {
      fireEvent.focus(input);
      jest.runOnlyPendingTimers();
    });

    const slots = container.querySelectorAll('.h-11.w-11');
    expect(slots).toHaveLength(6);
    for (const slot of slots) {
      expect(slot).not.toHaveClass('transition-all');
      expect(slot).toHaveClass(
        'transition-[box-shadow,border-color,background-color,color]',
        'motion-reduce:transition-none',
      );
    }

    const caret = container.querySelector('.animate-caret-blink');
    expect(caret).toBeInTheDocument();
    expect(caret).toHaveClass('duration-1000', 'motion-reduce:animate-none');

    act(() => {
      fireEvent.change(input, { target: { value: '123456' } });
      jest.runOnlyPendingTimers();
    });

    expect(onChange).toHaveBeenLastCalledWith('123456');
    expect(input).toHaveValue('123456');
    expect(screen.getByRole('separator')).toBeInTheDocument();

    unmount();
  });
});
