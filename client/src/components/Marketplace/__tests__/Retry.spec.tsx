import userEvent from '@testing-library/user-event';
import { act, render, screen } from '@testing-library/react';
import Retry from '../Retry';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

describe('Retry', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('stays disabled for a second after a click, even when the work finishes at once', async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    const onClick = jest.fn();
    render(<Retry onClick={onClick} />);
    const button = screen.getByRole('button', { name: 'com_ui_retry' });

    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();

    act(() => {
      jest.advanceTimersByTime(900);
    });
    expect(button).toBeDisabled();

    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(button).toBeEnabled();
  });
});
