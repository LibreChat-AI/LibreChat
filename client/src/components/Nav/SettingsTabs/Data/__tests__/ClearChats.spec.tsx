import React from 'react';
import axios from 'axios';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { LocalStorageKeys, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { playgroundSession } from '~/components/Chat/Playground/state';
import { ClearChats } from '../ClearChats';

const mockNewConversation = jest.fn();
const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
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
    queryClient,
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
    localStorage.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
  });

  it('exercises the real clear conversations mutation across pending, error recovery, retry close, storage cleanup, and cache invalidation', async () => {
    const draftKey = `${LocalStorageKeys.TEXT_DRAFT}conv-1`;
    localStorage.setItem(draftKey, 'unsent draft');

    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: { data: unknown }) => void;
    const deleteSpy = jest
      .spyOn(axios, 'delete')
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

    const { queryClient } = renderClearChats();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_clear_all_chats' }));

    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    const cancel = screen.getByRole('button', { name: /cancel/i });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledWith('/api/convos/all');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('com_ui_delete');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Escape and duplicate clicks do not close or double-submit.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Error keeps dialog open, preserves local draft storage, shows toast, re-enables buttons, and restores focus.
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
    expect(localStorage.getItem(draftKey)).toBe('unsent draft');

    // Retry succeeds, invalidates conversation caches, clears conversation localStorage, starts a new conversation, and closes dialog.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    resolveSecond({ data: { deletedCount: 3 } });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(localStorage.getItem(draftKey)).toBeNull();
    expect(mockNewConversation).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.allConversations]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.pinnedConversations]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.conversationTags]);
  });

  it('closes the confirmation dialog when playground defers the action for unsaved draft confirmation', async () => {
    const deleteSpy = jest.spyOn(axios, 'delete');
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
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(jotaiStore.get(playgroundSession)?.leaving).toBe(true);
  });
});
