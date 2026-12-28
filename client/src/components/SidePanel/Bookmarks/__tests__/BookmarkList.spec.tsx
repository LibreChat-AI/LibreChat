import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { TConversationTag } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import useBookmarkMoves from '../useBookmarkMoves';
import BookmarkList from '../BookmarkList';

const mockUpdate = jest.fn().mockResolvedValue({});

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { updateConversationTag: (...args: unknown[]) => mockUpdate(...args) },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, opts?: { count?: number; 0?: string; 1?: string }) => {
    if (opts?.[0] != null) {
      return `${key}:${opts[0]}/${opts[1]}`;
    }
    return opts?.count != null ? `${key}:${opts.count}` : key;
  },
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
const mockAnnounce = jest.fn();
jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({ announcePolite: mockAnnounce }),
}));
jest.mock('~/data-provider', () => ({
  useDeleteConversationTagMutation: () => ({ mutateAsync: jest.fn() }),
}));
jest.mock('~/components/Bookmarks', () => {
  const { OGDialog } = jest.requireActual('@librechat/client');
  return {
    BookmarkEditDialog: ({ children, open }: { children?: React.ReactNode; open: boolean }) => (
      <OGDialog open={open}>{children}</OGDialog>
    ),
  };
});

const bookmark = (position: number, tag: string): TConversationTag => ({
  _id: tag,
  user: 'u',
  tag,
  description: `${tag} description`,
  createdAt: '',
  updatedAt: '',
  count: position + 1,
  /* The server numbers from one. */
  position: position + 1,
});
const bookmarks = [bookmark(0, 'alpha'), bookmark(1, 'beta'), bookmark(2, 'gamma')];

function List() {
  const moves = useBookmarkMoves(bookmarks);
  return <BookmarkList bookmarks={moves.rows} moves={moves} />;
}

const renderList = (workspace: boolean) =>
  render(
    <DndProvider backend={HTML5Backend}>
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider value={workspace}>
          <List />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DndProvider>,
  );

const names = () =>
  screen.getAllByRole('listitem').map((item) => /alpha|beta|gamma/.exec(item.textContent!)?.[0]);

describe.each([true, false])('BookmarkList (workspace: %s)', (workspace) => {
  beforeEach(() => mockUpdate.mockClear());

  it('lists every bookmark as a positioned list item', () => {
    renderList(workspace);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[1]).toHaveAttribute('aria-posinset', '2');
    expect(items[1]).toHaveAttribute('aria-setsize', '3');
  });

  it('moves a bookmark later and saves the position of its new place', async () => {
    renderList(workspace);
    if (workspace) {
      fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_bookmarks_move_later' })[0]);
    } else {
      const edit = screen.getAllByRole('button', { name: 'com_ui_bookmarks_edit' })[0];
      fireEvent.keyDown(edit, { key: 'ArrowUp', altKey: true });
      expect(names()).toEqual(['alpha', 'beta', 'gamma']);
      fireEvent.keyDown(edit, { key: 'ArrowDown', altKey: true });
    }
    expect(names()).toEqual(['beta', 'alpha', 'gamma']);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('alpha', { position: 2 }));
  });
});

describe('moving a bookmark from the keyboard', () => {
  const place = () =>
    screen
      .getAllByRole('listitem')
      .findIndex(
        (item) => item.contains(document.activeElement) && /alpha/.test(item.textContent!),
      );

  beforeEach(() => mockAnnounce.mockClear());

  it('keeps focus on the row action so the next key press moves it again', () => {
    renderList(false);
    act(() => screen.getAllByRole('button', { name: 'com_ui_bookmarks_edit' })[0].focus());

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', altKey: true });
    expect(place()).toBe(1);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', altKey: true });
    expect(place()).toBe(2);
    expect(document.activeElement).toHaveAccessibleName('com_ui_bookmarks_edit');
    expect(mockAnnounce).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'com_ui_moved_to_position:3/3' }),
    );
  });

  it('keeps focus on the tile when its move button is gone at the end of the list', () => {
    renderList(true);
    act(() => screen.getAllByRole('button', { name: 'com_ui_bookmarks_move_later' })[0].focus());

    fireEvent.click(document.activeElement!);
    expect(place()).toBe(1);
    expect(document.activeElement).toHaveAccessibleName('com_ui_bookmarks_move_later');
    fireEvent.click(document.activeElement!);
    expect(place()).toBe(2);
    expect(document.activeElement).toHaveAccessibleName('com_ui_bookmarks_move_earlier');
  });
});

describe('BookmarkList tiles', () => {
  it('offers no move that is not possible instead of a disabled one', () => {
    renderList(true);
    const earlier = screen.getAllByRole('button', { name: 'com_ui_bookmarks_move_earlier' });
    const later = screen.getAllByRole('button', { name: 'com_ui_bookmarks_move_later' });
    expect(earlier).toHaveLength(2);
    expect(later).toHaveLength(2);
    earlier.concat(later).forEach((button) => expect(button).toBeEnabled());
  });
  it('shows the description and chat count on the page', () => {
    renderList(true);
    expect(screen.getByText('alpha description')).toBeInTheDocument();
    expect(screen.getByText('com_ui_bookmarks_chat_count:1')).toBeInTheDocument();
  });
});
