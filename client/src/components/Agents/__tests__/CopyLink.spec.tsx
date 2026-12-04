import '@testing-library/jest-dom/extend-expect';
import { act, fireEvent, render, screen } from '@testing-library/react';
import CopyLink from '../CopyLink';

const mockShowToast = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) =>
    (
      ({
        com_agents_copy_link: 'Copy link',
        com_agents_link_copied: 'Link copied',
        com_agents_link_copy_failed: 'Failed to copy link',
      }) as Record<string, string>
    )[key] ?? key,
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

describe('CopyLink', () => {
  const writeText = jest.fn<Promise<void>, [string]>();

  beforeEach(() => {
    jest.useFakeTimers();
    mockShowToast.mockClear();
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
  });

  test('copies the URL, announces copied state, resets after timeout, and narrows transitions', async () => {
    render(<CopyLink url="https://chat.example/agents/agent_1" />);

    const button = screen.getByRole('button', { name: 'Copy link' });
    const widthWrapper = button.querySelector('span[aria-hidden="true"].grid') as HTMLElement;
    expect(widthWrapper).toHaveClass('transition-width', 'motion-reduce:transition-none');
    expect(widthWrapper).not.toHaveClass('transition-all');
    for (const slot of Array.from(widthWrapper.children)) {
      expect(slot).toHaveClass('transition-slide-label', 'motion-reduce:transition-none');
      expect(slot).not.toHaveClass('transition-all');
    }

    await act(async () => {
      fireEvent.click(button);
    });

    expect(writeText).toHaveBeenCalledWith('https://chat.example/agents/agent_1');
    expect(screen.getByRole('button', { name: 'Link copied' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Link copied');

    act(() => {
      jest.advanceTimersByTime(3000);
    });

    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  test('shows an error toast without entering copied state when clipboard write fails', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    render(<CopyLink url="https://chat.example/agents/agent_1" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    });

    expect(mockShowToast).toHaveBeenCalledWith({ message: 'Failed to copy link' });
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
  });

  test('does not write to clipboard when disabled', async () => {
    render(<CopyLink url="https://chat.example/agents/agent_1" disabled={true} />);

    const button = screen.getByRole('button', { name: 'Copy link' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await act(async () => {
      fireEvent.click(button);
    });

    expect(writeText).not.toHaveBeenCalled();
  });
});
