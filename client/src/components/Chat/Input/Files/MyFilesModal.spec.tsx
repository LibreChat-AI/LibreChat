import { useState } from 'react';
import { createStore, Provider } from 'jotai';
import { request } from 'librechat-data-provider';
import { filesFamily } from '@librechat/chat/react';
import userEvent from '@testing-library/user-event';
import { Button as MockButton } from '@librechat/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as mount, screen, waitFor } from '@testing-library/react';
import type { TFile } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { OnTrashed } from '~/hooks/Files/useDeleteFilesFromTable';
import type { CaptureAttachments } from '~/hooks/Files/useDraftUndo';
import useDraftUndo, { DraftUndoContext } from '~/hooks/Files/useDraftUndo';
import useDeleteFilesFromTable from '~/hooks/Files/useDeleteFilesFromTable';
import { MyFilesModal } from './MyFilesModal';

const mockGetFiles = jest.fn((): { data?: TFile[]; isError?: boolean; refetch?: () => void } => ({
  data: [],
}));

jest.mock('~/data-provider', () => ({
  useGetFiles: () => mockGetFiles(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function MockTable({
  data,
  onTrashed,
  capture,
}: {
  data: TFile[];
  onTrashed: OnTrashed;
  capture?: CaptureAttachments;
}) {
  const { deleteFiles } = useDeleteFilesFromTable(onTrashed, capture);
  return (
    <MockButton data-testid="files-table" onClick={() => void deleteFiles(data)}>
      {'Trash selected'}
    </MockButton>
  );
}
jest.mock('./Table', () => ({
  DataTable: (props: Parameters<typeof MockTable>[0]) => <MockTable {...props} />,
}));

function render(element: ReactElement, store = createStore()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return mount(
    <Provider store={store}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/c/draft']}>
          <Routes>
            <Route path="/c/:conversationId" element={element} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </Provider>,
  );
}

function Harness({ trigger }: { trigger: HTMLElement }) {
  const [open, setOpen] = useState(true);
  return <MyFilesModal open={open} onOpenChange={setOpen} triggerRef={{ current: trigger }} />;
}

describe('MyFilesModal focus restoration', () => {
  it('returns focus to the shortcut invoker instead of the account button', async () => {
    const user = userEvent.setup();
    const invoker = document.createElement('button');
    const inertSidebar = document.createElement('div');
    const accountButton = document.createElement('button');
    inertSidebar.setAttribute('inert', '');
    inertSidebar.append(accountButton);
    document.body.append(invoker, inertSidebar);
    invoker.focus();

    render(<Harness trigger={accountButton} />);
    await user.click(await screen.findByRole('button', { name: 'Close' }));

    await waitFor(() => expect(invoker).toHaveFocus());
  });

  it('falls back to the account button when the dialog opens from its menu', async () => {
    const user = userEvent.setup();
    const menu = document.createElement('div');
    const menuItem = document.createElement('button');
    const accountButton = document.createElement('button');
    menu.setAttribute('role', 'menu');
    menu.append(menuItem);
    document.body.append(menu, accountButton);
    menuItem.focus();

    render(<Harness trigger={accountButton} />);
    await user.click(await screen.findByRole('button', { name: 'Close' }));

    await waitFor(() => expect(accountButton).toHaveFocus());
  });
});

describe('MyFilesModal query states', () => {
  it('shows loading before the first file list arrives', () => {
    mockGetFiles.mockReturnValue({});
    render(<MyFilesModal open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('status')).toHaveAccessibleName('com_ui_loading');
    expect(screen.queryByTestId('files-table')).toBeNull();
  });

  it('offers a retry after an initial error', async () => {
    const refetch = jest.fn();
    mockGetFiles.mockReturnValue({ isError: true, refetch });
    render(<MyFilesModal open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_files_load_error');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

it.each([true, false])(
  'restores acknowledged files with the dialog closed during Undo: %p',
  async (close) => {
    const records = ['one', 'two'].map((id) => ({
      file_id: id,
      filename: id + '.txt',
      filepath: '/files/' + id,
      type: 'text/plain',
      user: 'owner',
      bytes: 5,
      object: 'file' as const,
      usage: 0,
      embedded: false,
    }));
    mockGetFiles.mockReturnValue({ data: records });
    const store = createStore();
    const pane = filesFamily(0);
    store.set(
      pane,
      new Map(records.map((file) => [file.file_id, { ...file, size: 5, progress: 1 }])),
    );
    let finish!: (value: { changed: string[]; failed: string[] }) => void;
    const post = jest
      .spyOn(request, 'post')
      .mockResolvedValueOnce({ changed: ['one', 'two'], failed: [] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    function Composer() {
      const capture = useDraftUndo();
      const [open, setOpen] = useState(true);
      return (
        <DraftUndoContext.Provider value={capture}>
          {open && <MyFilesModal open onOpenChange={setOpen} />}
        </DraftUndoContext.Provider>
      );
    }
    try {
      render(<Composer />, store);
      await userEvent.click(screen.getByRole('button', { name: 'Trash selected' }));
      await waitFor(() => expect(store.get(pane).size).toBe(0));
      fireEvent.click(await screen.findByRole('button', { name: 'com_files_undo' }));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(expect.stringContaining('/actions/restore'), {
          fileIds: ['one', 'two'],
        }),
      );
      if (close) {
        await userEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('dialog')).toBeNull();
      }
      await act(async () => finish({ changed: ['two'], failed: ['one'] }));
      await waitFor(() => expect([...store.get(pane).keys()]).toEqual(['two']));
      if (!close) {
        post.mockResolvedValueOnce({ changed: [], failed: ['one'] });
        jest.spyOn(request, 'get').mockResolvedValueOnce(records);
        await userEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
        expect(post).toHaveBeenLastCalledWith(expect.stringContaining('/actions/restore'), {
          fileIds: ['one'],
        });
        await waitFor(() => expect([...store.get(pane).keys()]).toEqual(['two', 'one']));
      }
    } finally {
      jest.restoreAllMocks();
    }
  },
);
