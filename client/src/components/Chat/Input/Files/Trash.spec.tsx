import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { filesFamily } from '@librechat/chat/react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Trash from './Trash';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getTrashedFiles: jest.fn(),
      restoreTrashedFiles: jest.fn(),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: { action?: string; name?: string }) =>
    values?.action ? values.action + ': ' + values.name : key,
}));

it('restores from Trash without adding the file to the current composer', async () => {
  const store = createStore();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const future = new Date(Date.now() + 60000).toISOString();
  const file = {
    file_id: 'removed',
    filename: 'notes.txt',
    bytes: 5,
    type: 'text/plain',
    trashedAt: new Date().toISOString(),
    purgeAfter: future,
  };
  const list = jest
    .spyOn(dataService, 'getTrashedFiles')
    .mockResolvedValueOnce({ files: [file], nextCursor: null })
    .mockResolvedValue({ files: [], nextCursor: null });
  const restore = jest
    .spyOn(dataService, 'restoreTrashedFiles')
    .mockResolvedValue({ changed: [file.file_id], failed: [] });
  try {
    render(
      <Provider store={store}>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    const actionsButton = await screen.findByRole('button', {
      name: 'com_assistants_actions: ' + file.filename,
    });
    expect(document.getElementById('my-files-trash-list')?.previousElementSibling).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    await userEvent.click(actionsButton);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_files_restore' }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith([file.file_id]));
    await screen.findByText('com_files_trash_empty');
    expect(store.get(filesFamily(0)).size).toBe(0);
    const trashSection = document.getElementById('my-files-trash-list');
    expect(trashSection).toHaveClass('flex', 'flex-col');
    expect(trashSection).not.toHaveClass('hover:bg-surface-hover');
    expect(trashSection?.previousElementSibling).toBeNull();
    const emptyState = trashSection?.querySelector('[data-empty-state]');
    expect(emptyState).toHaveClass('flex-1');
    expect(emptyState).not.toHaveClass('hover:bg-surface-hover');
  } finally {
    list.mockRestore();
    restore.mockRestore();
    client.clear();
  }
});

it.each([null, 'second'])(
  'retries a failed background refresh with cached next cursor %s',
  async (nextCursor) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = { files: [], nextCursor };
    client.setQueryData([QueryKeys.trashedFiles], { pages: [page], pageParams: [undefined] });
    const list = jest
      .spyOn(dataService, 'getTrashedFiles')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ files: [], nextCursor: null });
    try {
      render(
        <Provider>
          <QueryClientProvider client={client}>
            <Trash />
          </QueryClientProvider>
        </Provider>,
      );
      await userEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
      await waitFor(() =>
        expect(screen.queryByText('com_files_load_error')).not.toBeInTheDocument(),
      );
      expect(list.mock.calls).toEqual([[undefined], [undefined]]);
    } finally {
      list.mockRestore();
      client.clear();
    }
  },
);
