import { createStore, Provider } from 'jotai';
import { filesFamily } from '@librechat/chat/react';
import { act, renderHook } from '@testing-library/react';
import { request, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TFile } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useDeleteFilesFromTable from '../useDeleteFilesFromTable';

const files = ['failed', 'deleted'].map((file_id) => ({ file_id, filename: file_id }) as TFile);

function setup() {
  const store = createStore();
  const pane = filesFamily(0);
  store.set(pane, new Map(files.map((file) => [file.file_id, { ...file, size: 5, progress: 1 }])));
  const client = new QueryClient();
  client.setQueryData([QueryKeys.files], files);
  const { result } = renderHook(useDeleteFilesFromTable, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <Provider store={store}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </Provider>
    ),
  });
  return { result, client, remaining: () => [...store.get(pane).keys()] };
}

describe('useDeleteFilesFromTable', () => {
  afterEach(() => jest.restoreAllMocks());

  it('removes acknowledged files from the cache and composer and leaves failures available for retry', async () => {
    jest.spyOn(request, 'post').mockResolvedValue({ failed: ['failed'], changed: ['deleted'] });
    const { result, remaining, client } = setup();
    await act(async () => {
      expect(await result.current.deleteFiles(files)).toEqual(new Set(['failed']));
    });
    expect(remaining()).toEqual(['failed']);
    expect(client.getQueryData([QueryKeys.files])).toEqual([files[0]]);
    expect(client.getQueryState([QueryKeys.files])?.isInvalidated).toBe(true);
  });

  it('refreshes an ambiguous failure and preserves attachment state', async () => {
    jest.spyOn(request, 'post').mockRejectedValue(new Error('Connection lost'));
    const { result, remaining, client } = setup();
    await act(async () => {
      expect(await result.current.deleteFiles(files)).toEqual(new Set(['failed', 'deleted']));
    });
    expect(remaining()).toEqual(['failed', 'deleted']);
    expect(client.getQueryData([QueryKeys.files])).toEqual(files);
    expect(client.getQueryState([QueryKeys.files])?.isInvalidated).toBe(true);
  });
});
