import { RecoilRoot } from 'recoil';
import { Provider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import type { TMessage, TConversation } from 'librechat-data-provider';
import Remove, { removalIsQuiet } from './Remove';
import { playgroundSession } from './state';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, deleteMessage: jest.fn() } };
});
const mockAnnounce = jest.fn();
jest.mock('~/Providers', () => ({ useLiveAnnouncer: () => ({ announcePolite: mockAnnounce }) }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
  useToastContext: () => ({ showToast: jest.fn() }),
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
});

it('removes an inserted leaf at once, announces it and focuses the parent turn', async () => {
  const inserted = row('b', 'a', { playgroundOrigin: true });
  const store = renderRemove(inserted, [row('a', null), inserted]);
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
  await waitFor(() => expect(store.get(playgroundSession)?.focusId).toBe('a'));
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

it('cannot be pressed while an editor is open', () => {
  renderRemove(row('a', null), [row('a', null)], true);
  expect(screen.getByRole('button', { name: 'com_ui_playground_remove' })).toBeDisabled();
});
