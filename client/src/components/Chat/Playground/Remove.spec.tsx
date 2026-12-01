import { RecoilRoot } from 'recoil';
import { Provider, createStore } from 'jotai';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TMessage, TConversation } from 'librechat-data-provider';
import Remove, { removalIsQuiet } from './Remove';
import { playgroundSession } from './state';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, deleteMessage: jest.fn() } };
});
const mockAnnounce = jest.fn();
const mockToast = jest.fn();
jest.mock('~/Providers', () => ({ useLiveAnnouncer: () => ({ announcePolite: mockAnnounce }) }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
  useToastContext: () => ({ showToast: mockToast }),
}));

const row = (messageId: string, parentMessageId: string | null, extra = {}) =>
  ({ messageId, parentMessageId, conversationId: 'chat', ...extra }) as TMessage;
const conversation = { conversationId: 'chat' } as TConversation;

describe('removalIsQuiet', () => {
  it('is quiet only for an inserted leaf with no siblings', () => {
    const inserted = row('b', 'a', { playgroundOrigin: true });
    expect(removalIsQuiet(inserted, [row('a', null), inserted])).toBe(true);
    expect(removalIsQuiet(inserted, [row('a', null), inserted, row('c', 'b')])).toBe(false);
    expect(removalIsQuiet(inserted, [row('a', null), inserted, row('d', 'a')])).toBe(false);
    expect(removalIsQuiet(row('b', 'a'), [row('a', null), row('b', 'a')])).toBe(false);
    expect(removalIsQuiet(inserted)).toBe(false);
  });
});

function renderRemove(message: TMessage, rows: TMessage[], disabled = false) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  client.setQueryData([QueryKeys.messages, 'chat'], rows);
  const store = createStore();
  store.set(playgroundSession, { conversationId: 'chat' });
  render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <Provider store={store}>
          <Remove message={message} conversation={conversation} disabled={disabled} />
        </Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return store;
}

beforeEach(() => {
  jest.mocked(dataService.deleteMessage).mockReset().mockResolvedValue(undefined);
  mockAnnounce.mockReset();
  mockToast.mockReset();
});

it('removes an inserted leaf at once, announces it and focuses the parent turn', async () => {
  const inserted = row('b', 'a', { playgroundOrigin: true });
  const store = renderRemove(inserted, [row('a', null), inserted]);
  const focused: Array<string | undefined> = [];
  store.sub(playgroundSession, () => focused.push(store.get(playgroundSession)?.focusId));
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_playground_remove' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() =>
    expect(dataService.deleteMessage).toHaveBeenCalledWith({
      conversationId: 'chat',
      messageId: 'b',
    }),
  );
  await waitFor(() =>
    expect(mockAnnounce).toHaveBeenCalledWith({
      message: 'com_ui_playground_removed',
      isStatus: true,
    }),
  );
  await waitFor(() => expect(focused).toContain('a'));
  await waitFor(() => expect(store.get(playgroundSession)?.focusId).toBeUndefined());
});

it('asks first for an original turn and deletes only after the confirmation', async () => {
  renderRemove(row('a', null), [row('a', null), row('b', 'a')]);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_playground_remove' }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(dataService.deleteMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_delete' }));
  await waitFor(() => expect(dataService.deleteMessage).toHaveBeenCalledTimes(1));
});

it('asks first for an inserted turn that has later replies', () => {
  const inserted = row('b', 'a', { playgroundOrigin: true });
  renderRemove(inserted, [row('a', null), inserted, row('c', 'b')]);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_playground_remove' }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(dataService.deleteMessage).not.toHaveBeenCalled();
});

it('keeps focus where it was when the delete is refused', async () => {
  jest.mocked(dataService.deleteMessage).mockRejectedValue(new Error('busy'));
  const inserted = row('b', 'a', { playgroundOrigin: true });
  const store = renderRemove(inserted, [row('a', null), inserted]);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_playground_remove' }));
  await waitFor(() => expect(dataService.deleteMessage).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  expect(mockAnnounce).not.toHaveBeenCalled();
  expect(store.get(playgroundSession)?.focusId).toBeUndefined();
});

it('sends one request for a double click', async () => {
  const inserted = row('b', 'a', { playgroundOrigin: true });
  renderRemove(inserted, [row('a', null), inserted]);
  const button = screen.getByRole('button', { name: 'com_ui_playground_remove' });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(dataService.deleteMessage).toHaveBeenCalledTimes(1));
  expect(mockToast).not.toHaveBeenCalled();
});

it('cannot be pressed while an editor is open', () => {
  renderRemove(row('a', null), [row('a', null)], true);
  expect(screen.getByRole('button', { name: 'com_ui_playground_remove' })).toBeDisabled();
});
