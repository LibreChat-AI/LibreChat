import React from 'react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { playgroundSession } from '~/components/Chat/Playground/state';
import { ClearChats } from '../ClearChats';

const mockClearAllConversations = jest.fn();
const mockClearAllConversationStorage = jest.fn();
const mockNewConversation = jest.fn();
const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('librechat-data-provider/react-query', () => {
  const { useMutation } = jest.requireActual('@tanstack/react-query');
  return {
    ...jest.requireActual('librechat-data-provider/react-query'),
    useClearConversationsMutation: () => useMutation(() => mockClearAllConversations()),
  };
});

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  clearAllConversationStorage: () => mockClearAllConversationStorage(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNewConvo: () => ({ newConversation: mockNewConversation }),
}));

function renderClearChats(jotaiStore = createStore()) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return {
    jotaiStore,
    ...render(
      <JotaiProvider store={jotaiStore}>
        <QueryClientProvider client={queryClient}>
          <ClearChats />
        </QueryClientProvider>
      </JotaiProvider>,
    ),
  };
}

describe('ClearChats', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps the confirmation dialog open with reserved button label while pending, recovers on error, and closes on retry success', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    mockClearAllConversations
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    renderClearChats();
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_clear_all_chats' }));

    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    const cancel = screen.getByRole('button', { name: /cancel/i });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('com_ui_delete');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Escape and duplicate clicks do not close or double-submit.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(mockClearAllConversations).toHaveBeenCalledTimes(1);

    // Error keeps dialog open, shows toast, re-enables buttons, and restores focus.
    rejectFirst(new Error('clear failed'));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_ui_clear_all_chats_error', status: 'error' }),
      ),
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute('aria-busy');
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();
    expect(mockClearAllConversationStorage).not.toHaveBeenCalled();

    // Retry succeeds, clears storage, starts a new conversation, and closes dialog.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(mockClearAllConversations).toHaveBeenCalledTimes(2);
    resolveSecond({ deletedCount: 3 });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockClearAllConversationStorage).toHaveBeenCalledTimes(1);
    expect(mockNewConversation).toHaveBeenCalledTimes(1);
  });

  it('closes the confirmation dialog when playground defers the action for unsaved draft confirmation', async () => {
    const jotaiStore = createStore();
    jotaiStore.set(playgroundSession, {
      conversationId: 'c1',
      saving: false,
      leaving: false,
      messageEdit: { dirty: true },
    });

    renderClearChats(jotaiStore);
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_clear_all_chats' }));
    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockClearAllConversations).not.toHaveBeenCalled();
    expect(jotaiStore.get(playgroundSession)?.leaving).toBe(true);
  });
});
