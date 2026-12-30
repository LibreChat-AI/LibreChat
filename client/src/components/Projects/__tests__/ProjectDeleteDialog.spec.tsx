import React from 'react';
import axios from 'axios';
import { ToastContext } from '@librechat/client';
import { QueryKeys } from 'librechat-data-provider';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TChatProject, TConversation } from 'librechat-data-provider';
import ProjectDeleteDialog from '../ProjectDeleteDialog';
import store from '~/store';

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ canUse: true }),
}));

const project: TChatProject = {
  _id: 'proj-1',
  name: 'Alpha Project',
  description: 'Test project',
  conversationCount: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

const activeConversation: TConversation = {
  conversationId: 'conv-1',
  title: 'Project chat',
  chatProjectId: 'proj-1',
  endpoint: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

function ActiveConversationObserver() {
  const conversation = useRecoilValue(store.conversationByIndex(0));
  return <div data-testid="active-project-id">{conversation?.chatProjectId ?? 'none'}</div>;
}

function renderDialog(initialPath = '/workspace/projects/proj-1', shown: TChatProject = project) {
  const showToast = jest.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onOpenChange = jest.fn();
  const utils = render(
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.conversationKeysAtom, [0]);
        set(store.conversationByIndex(0), activeConversation);
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ToastContext.Provider value={{ showToast }}>
          <ActiveConversationObserver />
          <MemoryRouter initialEntries={[initialPath]}>
            <Routes>
              <Route
                path="/workspace/projects/:projectId"
                element={
                  <ProjectDeleteDialog open={true} onOpenChange={onOpenChange} project={shown} />
                }
              />
              <Route path="/workspace/projects" element={<div data-testid="projects-index" />} />
            </Routes>
          </MemoryRouter>
        </ToastContext.Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return { ...utils, onOpenChange, queryClient, showToast };
}

const chat = (chatId: string) => ({ chatId, title: chatId, author: 'Olga', mine: false });
const page = (ids: string[], nextCursor: string | null = null) => ({
  chats: ids.map(chat),
  nextCursor,
});

/** Answers who has the project, and the chats shared with it. */
function answer(chats: () => Promise<unknown>) {
  jest
    .spyOn(axios, 'get')
    .mockImplementation(async (url) =>
      url.includes('/chats')
        ? { data: await chats() }
        : { data: { principals: [{ id: 'me' }, { id: 'olga' }], public: false } },
    );
}

describe('ProjectDeleteDialog', () => {
  const empty = { ...project, conversationCount: 0, sharedWith: 1 };
  const path = '/workspace/projects/proj-1';

  it.each([
    [['a'], '1 chat is shared with this project. That sharing ends.'],
    [['a', 'b', 'c'], '3 chats are shared with this project. That sharing ends.'],
  ])('counts the chats shared with it when the owner has none (%j)', async (ids, sentence) => {
    answer(async () => page(ids));
    renderDialog(path, empty);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('You have no chats in this project.');
    expect(dialog).not.toHaveTextContent('This project has no chats');
  });

  it.each([
    ['are still loading', () => new Promise(() => undefined)],
    ['could not be loaded', () => Promise.reject(new Error('down'))],
    ['are more than one page', async () => page(['a', 'b'], '2')],
  ])('gives no number while the shared chats %s', async (_state, chats) => {
    answer(chats);
    renderDialog(path, empty);
    const sentence = 'If chats are shared with this project, that sharing ends.';
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    await screen.findByText(/The people it is shared with lose the project/);
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/\d/);
  });

  it('says nothing about shared chats when there are none', async () => {
    answer(async () => page([]));
    renderDialog(path, empty);
    await screen.findByText(/The people it is shared with lose the project/);
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).not.toHaveTextContent('sharing ends'),
    );
  });

  it('says what it means for the people it is shared with, as a sentence of its own', async () => {
    answer(async () => page([]));
    renderDialog();
    const sentence = await screen.findByText(/The people it is shared with lose the project/);
    expect(sentence).not.toHaveTextContent('Its 2 chats stay');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Its 2 chats stay');
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps reserved label, busy semantics, and dialog lock while pending, then recovers on error and clears active project state on retry', async () => {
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

    const { onOpenChange, queryClient, showToast } = renderDialog('/workspace/projects/proj-1');
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    expect(screen.getByTestId('active-project-id')).toHaveTextContent('proj-1');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Delete "Alpha Project"?');
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'Its 2 chats stay in your chat list.',
    );
    const confirm = screen.getByRole('button', { name: 'Delete' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledWith('/api/projects/proj-1');
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(screen.getByText('Delete')).toHaveClass('opacity-0');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Pressing Escape or clicking again while pending does not close or double-submit.
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Failure keeps the dialog open, preserves active project state, surfaces an error toast, and restores focus.
    rejectFirst(new Error('network failure'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to delete project' }),
      ),
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute('aria-busy');
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('active-project-id')).toHaveTextContent('proj-1');

    // Retry succeeds, closes the dialog, clears the active conversation's project association, invalidates caches, and navigates to /projects.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    resolveSecond({ data: { deleted: true } });

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.getByTestId('active-project-id')).toHaveTextContent('none'));
    expect(await screen.findByTestId('projects-index')).toBeInTheDocument();
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.project, 'proj-1']);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.projects]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.pinnedConversations]);
  });
});
