import { RecoilRoot } from 'recoil';
import { ToastProvider } from '@librechat/client';
import { QueryKeys } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutHint: (_id: string, label: string) => label,
  useShortcutAriaKey: () => undefined,
}));

/** The conversation reset is not under test; the click handling around it is the real hook. */
jest.mock('~/hooks/useNewConvo', () => ({
  __esModule: true,
  default: () => ({ newConversation: jest.fn() }),
}));

import NewChat from '../NewChat';

/** A new tab follows the href, not the router, so a bare `/c/new` leaves a sub-path deployment. */
it('hands a modified click to the browser with the deployment base path in the href', () => {
  const base = document.createElement('base');
  base.setAttribute('href', '/chat/');
  document.head.appendChild(base);
  try {
    /** Seeded, so the real hook's file config query never reaches the network. */
    const queryClient = new QueryClient();
    queryClient.setQueryData([QueryKeys.fileConfig], {});
    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <ToastProvider>
            <NewChat />
          </ToastProvider>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    const link = screen.getByTestId('header-new-chat-button');

    expect(link).toHaveAttribute('href', '/chat/c/new');
    /** `fireEvent` returns false when a handler called `preventDefault`. */
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
  } finally {
    base.remove();
  }
});
