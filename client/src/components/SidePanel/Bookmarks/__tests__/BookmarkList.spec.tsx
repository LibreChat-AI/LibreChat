import { useState } from 'react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { TConversationTag } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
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

const renderList = (workspace: boolean, moveRow = jest.fn()) => {
  render(
    <DndProvider backend={HTML5Backend}>
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider value={workspace}>
          <BookmarkList bookmarks={bookmarks} rows={bookmarks} moveRow={moveRow} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DndProvider>,
  );
  return moveRow;
};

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
    const moveRow = renderList(workspace);
    if (workspace) {
      fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_bookmarks_move_later' })[0]);
    } else {
      expect(screen.queryByRole('button', { name: /bookmarks_move/ })).toBeNull();
      const edit = screen.getAllByRole('button', { name: 'com_ui_bookmarks_edit' })[0];
      fireEvent.keyDown(edit, { key: 'ArrowUp', altKey: true });
      expect(moveRow).not.toHaveBeenCalled();
      fireEvent.keyDown(edit, { key: 'ArrowDown', altKey: true });
    }
    expect(moveRow).toHaveBeenCalledWith(0, 1);
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(
        'alpha',
        expect.objectContaining({ tag: 'alpha', position: 2 }),
      ),
    );
  });
});

/** Holds the order as the panel does, so a move really puts the bookmark in another row. */
function Reorderable({ workspace }: { workspace: boolean }) {
  const [rows, setRows] = useState(bookmarks);
  return (
    <DndProvider backend={HTML5Backend}>
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider value={workspace}>
          <BookmarkList
            bookmarks={rows}
            rows={rows}
            moveRow={(from, to) =>
              setRows((prev) => {
                const next = [...prev];
                next.splice(to, 0, ...next.splice(from, 1));
                return next;
              })
            }
          />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    </DndProvider>
  );
}

describe('moving a bookmark from the keyboard', () => {
  const place = () =>
    screen
      .getAllByRole('listitem')
      .findIndex(
        (item) => item.contains(document.activeElement) && /alpha/.test(item.textContent!),
      );

  beforeEach(() => mockAnnounce.mockClear());

  it('keeps focus on the row action so the next key press moves it again', () => {
    render(<Reorderable workspace={false} />);
    act(() => screen.getAllByRole('button', { name: 'com_ui_bookmarks_edit' })[0].focus());
    expect(document.activeElement).toHaveAccessibleDescription('com_ui_bookmarks_reorder_hint');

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
    render(<Reorderable workspace={true} />);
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
