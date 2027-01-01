import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { filesFamily } from '@librechat/chat/react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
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
      purgeFile: jest.fn(),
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
      name: 'com_files_actions: ' + file.filename,
    });
    expect(document.getElementById('my-files-trash-list')?.previousElementSibling).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    await userEvent.click(actionsButton);
    const restoreItem = await screen.findByRole('menuitem', { name: 'com_files_restore' });
    const purgeItem = screen.getByRole('menuitem', { name: 'com_files_purge' });
    expect(restoreItem.closest('[title]')).toBeNull();
    expect(purgeItem.closest('[title]')).toBeNull();
    expect(purgeItem.tagName).toBe('BUTTON');
    expect(purgeItem).toHaveAttribute('type', 'button');
    await userEvent.click(restoreItem);
    await waitFor(() => expect(restore).toHaveBeenCalledWith([file.file_id]));
    await screen.findByText('com_files_trash_empty');
    expect(store.get(filesFamily(0)).size).toBe(0);
  } finally {
    list.mockRestore();
    restore.mockRestore();
    client.clear();
  }
});

it('keeps a file whose deletion failed, without offering restore', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const past = new Date(Date.now() - 60000).toISOString();
  const list = jest.spyOn(dataService, 'getTrashedFiles').mockResolvedValue({
    files: [
      {
        file_id: 'kept',
        filename: 'notes.txt',
        bytes: 5,
        type: 'text/plain',
        trashedAt: past,
        purgeAfter: past,
        deletion: 'failed',
      },
      {
        file_id: 'going',
        filename: 'going.txt',
        bytes: 5,
        type: 'text/plain',
        trashedAt: past,
        purgeAfter: past,
        deletion: 'running',
      },
    ],
    nextCursor: null,
  });
  try {
    render(
      <Provider>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    expect(await screen.findByText(/com_files_trash_delete_failed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_files_actions: going.txt' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'com_files_actions: notes.txt' }));
    expect(await screen.findByRole('menuitem', { name: 'com_files_restore' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await userEvent.click(screen.getByRole('menuitem', { name: 'com_files_purge' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  } finally {
    list.mockRestore();
    client.clear();
  }
});

it('enables restore for a failed Trash item marked restorable', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const past = new Date(Date.now() - 60000).toISOString();
  const list = jest
    .spyOn(dataService, 'getTrashedFiles')
    .mockResolvedValueOnce({
      files: [
        {
          file_id: 'legacy',
          filename: 'legacy.py',
          bytes: 5,
          type: 'text/plain',
          trashedAt: past,
          purgeAfter: past,
          deletion: 'failed',
          restorable: true,
        },
      ],
      nextCursor: null,
    })
    .mockResolvedValue({ files: [], nextCursor: null });
  const restore = jest
    .spyOn(dataService, 'restoreTrashedFiles')
    .mockResolvedValue({ changed: ['legacy'], failed: [] });
  try {
    render(
      <Provider>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_files_actions: legacy.py' }),
    );
    const restoreItem = await screen.findByRole('menuitem', { name: 'com_files_restore' });
    expect(restoreItem).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(restoreItem);
    await waitFor(() => expect(restore).toHaveBeenCalledWith(['legacy']));
  } finally {
    list.mockRestore();
    restore.mockRestore();
    client.clear();
  }
});

it('lets an unverified failed item try restore on demand and shows the error when refused', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const past = new Date(Date.now() - 60000).toISOString();
  const list = jest
    .spyOn(dataService, 'getTrashedFiles')
    .mockResolvedValueOnce({
      files: [
        {
          file_id: 'slow',
          filename: 'slow.py',
          bytes: 12,
          type: 'text/plain',
          trashedAt: past,
          purgeAfter: past,
          deletion: 'failed',
          unverified: true,
        },
      ],
      nextCursor: null,
    })
    .mockResolvedValue({
      files: [
        {
          file_id: 'slow',
          filename: 'slow.py',
          bytes: 12,
          type: 'text/plain',
          trashedAt: past,
          purgeAfter: past,
          deletion: 'failed',
        },
      ],
      nextCursor: null,
    });
  const restore = jest
    .spyOn(dataService, 'restoreTrashedFiles')
    .mockResolvedValue({ changed: [], failed: ['slow'] });
  try {
    render(
      <Provider>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_files_actions: slow.py' }),
    );
    const restoreItem = await screen.findByRole('menuitem', { name: 'com_files_restore' });
    expect(restoreItem).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(restoreItem);
    expect(await screen.findByRole('alert')).toHaveTextContent('com_files_trash_change_error');
    expect(restore).toHaveBeenCalledWith(['slow']);
    await userEvent.click(screen.getByRole('button', { name: 'com_files_actions: slow.py' }));
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'com_files_restore' })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    expect(screen.getByRole('menuitem', { name: 'com_files_purge' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  } finally {
    list.mockRestore();
    restore.mockRestore();
    client.clear();
  }
});

it('follows a running deletion until it ends', async () => {
  jest.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const past = new Date(Date.now() - 60000).toISOString();
  const file = {
    file_id: 'going',
    filename: 'going.txt',
    bytes: 5,
    type: 'text/plain',
    trashedAt: past,
    purgeAfter: past,
  };
  const list = jest
    .spyOn(dataService, 'getTrashedFiles')
    .mockResolvedValueOnce({ files: [{ ...file, deletion: 'running' }], nextCursor: null })
    .mockResolvedValue({ files: [{ ...file, deletion: 'failed' }], nextCursor: null });
  try {
    render(
      <Provider>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    const actions = { name: 'com_files_actions: going.txt' };
    expect(await screen.findByRole('button', actions)).toBeDisabled();
    await act(() => jest.advanceTimersByTimeAsync(5000));
    await waitFor(() => expect(screen.getByRole('button', actions)).toBeEnabled());
  } finally {
    list.mockRestore();
    client.clear();
    jest.useRealTimers();
  }
});

it.each([
  ['FILE_CLEANUP_BLOCKED', 'com_files_delete_setup'],
  [undefined, 'com_files_trash_change_error'],
])('explains a permanent delete refused with code %s', async (code, message) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const list = jest.spyOn(dataService, 'getTrashedFiles').mockResolvedValue({
    files: [
      {
        file_id: 'kept',
        filename: 'notes.txt',
        bytes: 5,
        type: 'text/plain',
        trashedAt: new Date().toISOString(),
        purgeAfter: new Date(Date.now() + 60000).toISOString(),
      },
    ],
    nextCursor: null,
  });
  const purge = jest.spyOn(dataService, 'purgeFile').mockRejectedValue(
    Object.assign(new Error('refused'), {
      isAxiosError: true,
      response: { status: 503, data: { code } },
    }),
  );
  try {
    render(
      <Provider>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_files_actions: notes.txt' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_files_purge' }));
    await userEvent.click(await screen.findByRole('button', { name: 'com_files_purge' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);

    /* A later restore that fails is its own failure, not the refused delete again. */
    jest
      .spyOn(dataService, 'restoreTrashedFiles')
      .mockResolvedValueOnce({ changed: [], failed: ['kept'] });
    await userEvent.click(screen.getByRole('button', { name: 'com_files_actions: notes.txt' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_files_restore' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('com_files_trash_change_error'),
    );
  } finally {
    list.mockRestore();
    purge.mockRestore();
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

it('omits Retry on HTTP 403 and keeps loaded trash rows visible when a later page fails', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const list = jest
    .spyOn(dataService, 'getTrashedFiles')
    .mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
  try {
    const view = render(
      <Provider>
        <QueryClientProvider client={client}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('com_files_load_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    view.unmount();
  } finally {
    list.mockRestore();
    client.clear();
  }

  const pagedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pagedList = jest
    .spyOn(dataService, 'getTrashedFiles')
    .mockResolvedValueOnce({
      files: [
        {
          file_id: 't1',
          filename: 'kept.txt',
          bytes: 12,
          type: 'text/plain',
          trashedAt: new Date().toISOString(),
          purgeAfter: new Date(Date.now() + 60000).toISOString(),
        },
      ],
      nextCursor: 'page-2',
    })
    .mockRejectedValueOnce(new Error('page-2-down'))
    .mockResolvedValueOnce({ files: [], nextCursor: null });
  try {
    render(
      <Provider>
        <QueryClientProvider client={pagedClient}>
          <Trash />
        </QueryClientProvider>
      </Provider>,
    );
    expect(await screen.findByText('kept.txt')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_files_load_error');
    expect(screen.getByText('kept.txt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(pagedList.mock.calls).toEqual([[undefined], ['page-2'], ['page-2']]);
  } finally {
    pagedList.mockRestore();
    pagedClient.clear();
  }
});
