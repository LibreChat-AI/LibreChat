import { useState } from 'react';
import { RecoilRoot } from 'recoil';
import { getDefaultStore } from 'jotai';
import { BrowserRouter } from 'react-router-dom';
import { sideChatAtom } from '@librechat/chat/react';
import { Toaster, ToastProvider, toastsAtom } from '@librechat/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { dataService, EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { getNewConversationDraftId, setDraft } from '~/utils';
import useNavigateToConvo from '../useNavigateToConvo';
import { SetConvoProvider } from '~/Providers';
import { mainTextareaId } from '~/common';
import useArchive from '../useArchive';
import store from '~/store';
import '~/locales/i18n';

/** A copy, so each test can answer the requests itself. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

const chat = (conversationId: string, isArchived = false) =>
  ({
    conversationId,
    title: conversationId,
    endpoint: EModelEndpoint.openAI,
    isArchived,
  }) as TConversation;

let archiveRequest: jest.SpiedFunction<typeof dataService.archiveConversation>;
const at = () => window.location.pathname;

/** A menu on a row, which is gone as soon as it has been used. */
function Row({ id, onUsed }: { id: string; onUsed: () => void }) {
  const { archive } = useArchive();
  return (
    <button
      onClick={() => {
        archive(id);
        onUsed();
      }}
    >
      {`Archive ${id}`}
    </button>
  );
}

function App() {
  const [rows, setRows] = useState(['a', 'b']);
  const { navigateToConvo } = useNavigateToConvo();
  const { archive, restore } = useArchive(() => setRows([]));
  return (
    <>
      {rows.map((id) => (
        <Row key={id} id={id} onUsed={() => setRows((prev) => prev.filter((row) => row !== id))} />
      ))}
      <button onClick={() => navigateToConvo(chat('elsewhere'))}>{'Open elsewhere'}</button>
      <button onClick={() => archive('a')}>{'Archive the open chat'}</button>
      <button onClick={() => restore('a')}>{'Restore a'}</button>
      <textarea id={mainTextareaId} aria-label="Message" />
      <Toaster />
    </>
  );
}

function open(id: string, { address = id } = {}) {
  window.history.pushState({}, '', `/c/${address}`);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.openAI]: { order: 0 } });
  render(
    <QueryClientProvider client={client}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.queriesEnabled, false);
          set(store.conversationByIndex(0), chat(id));
        }}
      >
        <BrowserRouter>
          <SetConvoProvider>
            <ToastProvider>
              <App />
            </ToastProvider>
          </SetConvoProvider>
        </BrowserRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const write = (value: string) =>
  fireEvent.change(screen.getByLabelText('Message'), { target: { value } });
const undos = () => screen.queryAllByRole('button', { name: 'Undo' });
const archiveRow = async (id: string) => {
  const before = undos().length;
  press(`Archive ${id}`);
  await waitFor(() => expect(undos()).toHaveLength(before + 1));
};

beforeEach(() => {
  archiveRequest = jest
    .spyOn(dataService, 'archiveConversation')
    .mockImplementation(async ({ conversationId, isArchived }) => chat(conversationId, isArchived));
  /** Never answers: a chat opened for the first time stays on its way. */
  jest.spyOn(dataService, 'getConversationById').mockReturnValue(new Promise(() => undefined));
});

/** The store outlives a test, and so would the toasts of the one before. */
afterEach(() => {
  localStorage.clear();
  act(() => {
    getDefaultStore().set(toastsAtom, []);
    getDefaultStore().set(sideChatAtom, null);
  });
});

it('reopens the chat that archiving took off the screen, once its row is gone', async () => {
  open('a');
  await archiveRow('a');
  expect(at()).toBe('/c/new');

  press('Undo');
  await waitFor(() => expect(at()).toBe('/c/a'));
  expect(archiveRequest).toHaveBeenLastCalledWith({ conversationId: 'a', isArchived: false });
  expect(undos()).toHaveLength(0);
});

it('leaves a new chat alone when another chat is archived, and stays there on Undo', async () => {
  open('new');
  await archiveRow('a');

  press('Undo');
  expect(await screen.findByText('Conversation unarchived')).toBeInTheDocument();
  expect(at()).toBe('/c/new');
});

it('keeps an Undo for each of two chats and reopens only the one that was on screen', async () => {
  open('a');
  await archiveRow('a');
  await archiveRow('b');

  fireEvent.click(undos()[1]);
  expect(await screen.findByText('Conversation unarchived')).toBeInTheDocument();
  expect(archiveRequest).toHaveBeenLastCalledWith({ conversationId: 'b', isArchived: false });
  expect(at()).toBe('/c/new');

  press('Undo');
  await waitFor(() => expect(at()).toBe('/c/a'));
});

it('does not pull the reader back from a chat they chose since, even while it loads', async () => {
  open('a');
  await archiveRow('a');
  press('Open elsewhere');
  expect(at()).toBe('/c/new');

  press('Undo');
  expect(await screen.findByText('Conversation unarchived')).toBeInTheDocument();
  expect(at()).toBe('/c/new');
});

it('reopens the chat when the message being written is kept as a draft', async () => {
  open('a');
  await archiveRow('a');
  write('Next question');
  setDraft({ id: getNewConversationDraftId(), value: 'Next question' });

  press('Undo');
  await waitFor(() => expect(at()).toBe('/c/a'));
});

it.each([
  ['a message that is not kept as a draft', () => write('Next question')],
  [
    'a chat opened beside the new one',
    () => act(() => getDefaultStore().set(sideChatAtom, { conversation: chat('beside') })),
  ],
])('stays with %s', async (_name, start) => {
  open('a');
  await archiveRow('a');
  start();

  press('Undo');
  expect(await screen.findByText('Conversation unarchived')).toBeInTheDocument();
  expect(at()).toBe('/c/new');
});

it.each([
  [404, 'Conversation not found'],
  [500, 'Failed to unarchive conversation'],
])('says so when the chat cannot be restored (%s)', async (status, message) => {
  open('a');
  await archiveRow('a');
  archiveRequest.mockRejectedValue({ status });

  press('Undo');
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(at()).toBe('/c/new');
});

it('offers no Undo and stays when archiving fails', async () => {
  open('a');
  archiveRequest.mockRejectedValue({ response: { status: 500 } });
  press('Archive a');

  expect(await screen.findByText('Failed to archive conversation')).toBeInTheDocument();
  expect(undos()).toHaveLength(0);
  expect(at()).toBe('/c/a');
});

/** The first reply of a new chat gives it an id before the address carries it. */
it('treats a new chat as open while the address does not name it yet', async () => {
  open('a', { address: 'new' });
  await archiveRow('a');

  press('Undo');
  await waitFor(() => expect(at()).toBe('/c/a'));
});

it('asks once when a chat is archived from two places before the answer', async () => {
  open('a');
  press('Archive the open chat');
  await archiveRow('a');

  expect(archiveRequest).toHaveBeenCalledTimes(1);
  expect(undos()).toHaveLength(1);
});

it('leaves a chat opened while the archive was on its way', async () => {
  let land = () => undefined as void;
  archiveRequest.mockReturnValue(
    new Promise((resolve) => {
      land = () => resolve(chat('a', true));
    }),
  );
  open('a');
  press('Archive a');
  act(() => window.history.pushState({}, '', '/c/other'));
  await act(async () => land());

  await waitFor(() => expect(undos()).toHaveLength(1));
  expect(at()).toBe('/c/other');
});

it('stays on a chat it restores and tells its caller', async () => {
  open('a');
  press('Restore a');

  await waitFor(() => expect(archiveRequest).toHaveBeenCalledTimes(1));
  expect(archiveRequest).toHaveBeenCalledWith({ conversationId: 'a', isArchived: false });
  await waitFor(() => expect(screen.queryByText('Archive b')).not.toBeInTheDocument());
  expect(at()).toBe('/c/a');
  expect(undos()).toHaveLength(0);
});
