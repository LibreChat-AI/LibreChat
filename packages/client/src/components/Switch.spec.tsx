import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { Switch } from './Switch';

describe('Switch', () => {
  it('toggles via pointer click and keyboard while preserving reduced-motion and RTL classes', async () => {
    const user = userEvent.setup();
    const onCheckedChange = jest.fn();

    const { rerender } = render(
      <Switch
        aria-label="Enable notifications"
        checked={false}
        onCheckedChange={onCheckedChange}
      />,
    );

    const control = screen.getByRole('switch', { name: 'Enable notifications' });
    const thumb = control.firstElementChild as HTMLElement;

    expect(control).toHaveAttribute('data-state', 'unchecked');
    expect(control).toHaveClass('transition-colors', 'motion-reduce:transition-none');
    expect(thumb).toHaveClass(
      'transition-transform',
      'data-[state=checked]:translate-x-theme-switch-travel',
      'dir-rtl:data-[state=checked]:-translate-x-theme-switch-travel',
      'motion-reduce:transition-none',
    );

    await user.click(control);
    expect(onCheckedChange).toHaveBeenLastCalledWith(true);

    rerender(
      <Switch aria-label="Enable notifications" checked={true} onCheckedChange={onCheckedChange} />,
    );
    expect(control).toHaveAttribute('data-state', 'checked');

    control.focus();
    expect(control).toHaveFocus();
    await user.keyboard(' ');
    expect(onCheckedChange).toHaveBeenLastCalledWith(false);
  });

  it('does not toggle while disabled', async () => {
    const user = userEvent.setup();
    const onCheckedChange = jest.fn();

    render(
      <Switch
        aria-label="Locked toggle"
        checked={false}
        disabled
        onCheckedChange={onCheckedChange}
      />,
    );

    const control = screen.getByRole('switch', { name: 'Locked toggle' });
    expect(control).toBeDisabled();
    await user.click(control);
    expect(onCheckedChange).not.toHaveBeenCalled();
  });
});
