import { DndProvider } from 'react-dnd';
import userEvent from '@testing-library/user-event';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversationTag } from 'librechat-data-provider';
import BookmarkPanel from '../BookmarkPanel';

const mockToast = jest.fn();
const mockAnnounce = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getConversationTags: jest.fn(),
      updateConversationTag: jest.fn(),
    },
  };
});
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
jest.mock('~/Providers', () => ({
  ...jest.requireActual('~/Providers'),
  useLiveAnnouncer: () => ({ announcePolite: mockAnnounce }),
}));
jest.mock('~/hooks', () => ({
  ...jest.requireActual('~/hooks'),
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values?.[0] != null ? `${key}:${Object.values(values).join('/')}` : key,
}));

const bookmark = (tag: string, position: number): TConversationTag => ({
  _id: `id-${tag}`,
  user: 'user-1',
  tag,
  description: '',
  position,
  count: 1,
  createdAt: '',
  updatedAt: '',
});

const update = jest.mocked(dataService.updateConversationTag);

/** The stored bookmarks, with the gaps in their positions that a long-lived account has. */
let stored: TConversationTag[];

/** Renumbers the bookmarks in between, as the server does. */
const store = async (tag: string, { position = 0 }: { position?: number }) => {
  const from = stored.find((item) => item.tag === tag)!.position;
  stored = stored.map((item) => {
    if (item.tag === tag) {
      return { ...item, position };
    }
    if (item.position > from && item.position <= position) {
      return { ...item, position: item.position - 1 };
    }
    if (item.position < from && item.position >= position) {
      return { ...item, position: item.position + 1 };
    }
    return item;
  });
  return stored.find((item) => item.tag === tag)!;
};

const order = () => screen.getAllByRole('listitem').map((item) => item.textContent);
const storedOrder = () =>
  [...stored].sort((a, b) => a.position - b.position).map((item) => item.tag);
const grip = (tag: string) => screen.findByRole('button', { name: `com_ui_bookmarks_move:${tag}` });

const move = async (tag: string, choice: string) => {
  await userEvent.click(await grip(tag));
  await userEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`${choice}\\b`) }));
};

const renderPanel = (bookmarks: TConversationTag[]) => {
  stored = bookmarks;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const app = (open: boolean) => (
    <DndProvider backend={HTML5Backend}>
      <QueryClientProvider client={client}>{open && <BookmarkPanel />}</QueryClientProvider>
    </DndProvider>
  );
  const { rerender } = render(app(true));
  return {
    reopen: () => {
      rerender(app(false));
      rerender(app(true));
    },
    /** Renames a bookmark on the server and in the cache, as saving the edit dialog does. */
    rename: async (from: string, to: string) => {
      stored = stored.map((item) => (item.tag === from ? { ...item, tag: to } : item));
      client.setQueryData([QueryKeys.conversationTags], [...stored]);
      /* The panel hears of it a tick later. */
      await new Promise((resolve) => setTimeout(resolve));
    },
  };
};

const gapped = () => [bookmark('alpha', 3), bookmark('beta', 7), bookmark('gamma', 12)];

beforeEach(() => {
  jest.clearAllMocks();
  update.mockImplementation(store);
  jest.mocked(dataService.getConversationTags).mockImplementation(async () => [...stored]);
});

it('offers only the moves a bookmark can make, and keeps its grip focused after one', async () => {
  renderPanel(gapped());
  await userEvent.click(await grip('alpha'));
  const items = await screen.findAllByRole('menuitem');
  expect(items.map((item) => item.textContent)).toEqual([
    expect.stringContaining('com_ui_move_down'),
    'com_ui_move_to_bottom',
  ]);
  await userEvent.click(items[1]);

  expect(order()).toEqual(['beta', 'gamma', 'alpha']);
  expect(await grip('alpha')).toHaveFocus();
  expect(mockAnnounce).toHaveBeenLastCalledWith(
    expect.objectContaining({ message: 'com_ui_moved_to_position:3/3' }),
  );
  await waitFor(() => expect(storedOrder()).toEqual(['beta', 'gamma', 'alpha']));
});

it('puts a bookmark back, with its grip still focused, when the move is not saved', async () => {
  let fail = (_error: Error) => {};
  update.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
  renderPanel(gapped());
  await move('gamma', 'com_ui_move_to_top');
  expect(order()).toEqual(['gamma', 'alpha', 'beta']);

  await act(async () => fail(new Error('unavailable')));
  await waitFor(() => expect(order()).toEqual(['alpha', 'beta', 'gamma']));
  expect(await grip('gamma')).toHaveFocus();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'com_ui_bookmarks_move_error' }),
  );
});

it('shows a rename made while a move that then fails was waiting', async () => {
  let fail = (_error: Error) => {};
  update.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
  const { rename } = renderPanel(gapped());
  await move('gamma', 'com_ui_move_to_top');
  await act(() => rename('alpha', 'renamed'));

  await act(async () => fail(new Error('unavailable')));
  await waitFor(() => expect(order()).toEqual(['renamed', 'beta', 'gamma']));
});

it('stores the order on screen when bookmarks are moved faster than they are saved', async () => {
  let release = () => {};
  update.mockImplementationOnce(async (tag, payload) => {
    await new Promise<void>((resolve) => (release = resolve));
    return store(tag, payload);
  });
  renderPanel(gapped());
  await move('gamma', 'com_ui_move_to_top');
  await move('beta', 'com_ui_move_up');
  expect(order()).toEqual(['gamma', 'beta', 'alpha']);
  expect(update).toHaveBeenCalledTimes(1);

  await act(async () => release());
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  expect(storedOrder()).toEqual(['gamma', 'beta', 'alpha']);
});

it('joins the moves still being saved when the panel is closed and opened again', async () => {
  let release = () => {};
  update.mockImplementationOnce(async (tag, payload) => {
    await new Promise<void>((resolve) => (release = resolve));
    return store(tag, payload);
  });
  const { reopen } = renderPanel(gapped());
  await move('gamma', 'com_ui_move_to_top');
  reopen();
  await grip('gamma');
  expect(order()).toEqual(['gamma', 'alpha', 'beta']);
  await move('beta', 'com_ui_move_up');
  expect(update).toHaveBeenCalledTimes(1);

  await act(async () => release());
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  expect(storedOrder()).toEqual(['gamma', 'beta', 'alpha']);
  expect(order()).toEqual(['gamma', 'beta', 'alpha']);
});

it('shows a saved move in a reopened panel before the list is read again', async () => {
  const { reopen } = renderPanel(gapped());
  await grip('alpha');
  jest.mocked(dataService.getConversationTags).mockReturnValue(new Promise(() => {}));
  await move('gamma', 'com_ui_move_to_top');
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  reopen();
  await grip('gamma');
  expect(order()).toEqual(['gamma', 'alpha', 'beta']);
});

it('moves past the bookmark above on screen when a search hides the ones between', async () => {
  renderPanel([...gapped(), bookmark('delta', 20)]);
  await grip('alpha');
  await userEvent.type(screen.getByRole('textbox'), 'l');
  expect(order()).toEqual(['alpha', 'delta']);
  await move('delta', 'com_ui_move_up');
  expect(order()).toEqual(['delta', 'alpha']);
});

it('moves with Alt and an arrow key from the grip, closed or open', async () => {
  renderPanel(gapped());
  const alpha = await grip('alpha');
  act(() => alpha.focus());
  await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
  expect(order()).toEqual(['beta', 'alpha', 'gamma']);
  expect(screen.queryByRole('menu')).toBeNull();

  await userEvent.keyboard('{Enter}');
  await screen.findByRole('menu');
  await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
  expect(order()).toEqual(['beta', 'gamma', 'alpha']);
  expect(await grip('alpha')).toHaveFocus();
});

it('has nothing to press on the grip of the only bookmark', async () => {
  renderPanel([bookmark('alpha', 1)]);
  await screen.findByRole('group', { name: 'alpha' });
  expect(screen.queryByRole('button', { name: /bookmarks_move/ })).toBeNull();
});
