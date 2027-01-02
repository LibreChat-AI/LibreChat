import React from 'react';
import axios from 'axios';
import { ToastContext } from '@librechat/client';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Constants, EModelEndpoint, LocalStorageKeys, QueryKeys } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { playgroundSession } from '~/components/Chat/Playground/state';
import { ClearChats } from '../ClearChats';
import store from '~/store';

const activeConversation: TConversation = {
  conversationId: 'conv-1',
  title: 'Old chat',
  endpoint: EModelEndpoint.openAI,
  model: 'gpt-4o',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

function ActiveConversationState() {
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const location = useLocation();
  return (
    <>
      <div data-testid="active-conversation-id">{conversation?.conversationId ?? 'none'}</div>
      <div data-testid="current-path">{location.pathname}</div>
    </>
  );
}

function renderClearChats(jotaiStore = createStore()) {
  const showToast = jest.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData([QueryKeys.endpoints], {
    openAI: { order: 0, userProvide: false },
  });
  queryClient.setQueryData([QueryKeys.models], {
    openAI: ['gpt-4o'],
  });
  return {
    jotaiStore,
    queryClient,
    showToast,
    ...render(
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.conversationKeysAtom, [0]);
          set(store.conversationByIndex(0), activeConversation);
        }}
      >
        <JotaiProvider store={jotaiStore}>
          <QueryClientProvider client={queryClient}>
            <ToastContext.Provider value={{ showToast }}>
              <MemoryRouter initialEntries={['/c/conv-1']}>
                <ActiveConversationState />
                <ClearChats />
              </MemoryRouter>
            </ToastContext.Provider>
          </QueryClientProvider>
        </JotaiProvider>
      </RecoilRoot>,
    ),
  };
}

describe('ClearChats', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
  });

  it('exercises the real clear conversations and newConvo hooks across pending, error recovery, retry close, and active-conversation reset', async () => {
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

    const { queryClient, showToast } = renderClearChats();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    expect(screen.getByTestId('active-conversation-id')).toHaveTextContent('conv-1');
    expect(screen.getByTestId('current-path')).toHaveTextContent('/c/conv-1');

    fireEvent.click(screen.getByRole('button', { name: 'Delete all chats' }));

    const confirm = await screen.findByRole('button', { name: 'Delete' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledWith('/api/convos/all');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('Delete');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Escape and duplicate clicks do not close or double-submit.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Error keeps dialog open, preserves local draft and active conversation, shows toast, and restores focus.
    rejectFirst(new Error('clear failed'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to delete all chats', status: 'error' }),
      ),
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute('aria-busy');
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();
    expect(localStorage.getItem(draftKey)).toBe('unsent draft');
    expect(screen.getByTestId('active-conversation-id')).toHaveTextContent('conv-1');

    // Retry succeeds, invalidates conversation caches, clears storage, resets active conversation to new, navigates to /c/new, and closes dialog.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    resolveSecond({ data: { deletedCount: 3 } });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(localStorage.getItem(draftKey)).toBeNull();
    // The router renders the new address in a transition, which can land after the chat id.
    await waitFor(() => {
      expect(screen.getByTestId('active-conversation-id')).toHaveTextContent(Constants.NEW_CONVO);
      expect(screen.getByTestId('current-path')).toHaveTextContent('/c/new');
    });
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.allConversations]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.pinnedConversations]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.conversationTags]);
  });

  it('asks to move the files too only when that is ticked, and forgets the tick on reopening', async () => {
    const deleteSpy = jest.spyOn(axios, 'delete').mockRejectedValue(new Error('clear failed'));
    renderClearChats();
    const name = 'Also move their files to Trash';
    const openDialog = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Delete all chats' }));

    openDialog();
    const box = await screen.findByRole('checkbox', { name });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(deleteSpy).toHaveBeenCalledWith('/api/convos/all', {
        data: { arg: { trashFiles: true } },
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    openDialog();
    expect(await screen.findByRole('checkbox', { name })).not.toBeChecked();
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
    fireEvent.click(screen.getByRole('button', { name: 'Delete all chats' }));
    const confirm = await screen.findByRole('button', { name: 'Delete' });
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(jotaiStore.get(playgroundSession)?.leaving).toBe(true);
  });
});
