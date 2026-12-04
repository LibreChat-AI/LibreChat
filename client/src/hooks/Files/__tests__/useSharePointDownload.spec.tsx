import React from 'react';
import { dataService } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SharePointFile } from '~/data-provider/Files';
import useSharePointDownload from '../useSharePointDownload';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

const attachment: SharePointFile = {
  id: 'item-1',
  name: 'notes.txt',
  size: 5,
  webUrl: 'https://contoso.sharepoint.com/notes.txt',
  driveId: 'drive-1',
  itemId: 'item-1',
};

afterEach(() => jest.restoreAllMocks());

it('downloads through LibreChat on every batch without requesting a Graph token', async () => {
  const token = jest.spyOn(dataService, 'getGraphApiToken');
  const download = jest.spyOn(dataService, 'downloadSharePointFile').mockResolvedValue({
    ok: true,
    headers: {
      get: (key: string) =>
        ({ 'content-disposition': 'attachment', 'x-sharepoint-content-type': 'text/plain' })[key] ??
        null,
    },
    blob: async () => new Blob(['hello']),
  } as Response);
  const client = new QueryClient();
  const { result } = renderHook(() => useSharePointDownload(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  await act(async () => {
    await expect(result.current.downloadSharePointFiles([attachment])).resolves.toHaveLength(1);
    await expect(result.current.downloadSharePointFiles([attachment])).resolves.toHaveLength(1);
  });

  expect(download.mock.calls).toEqual([
    ['drive-1', 'item-1', expect.any(AbortSignal)],
    ['drive-1', 'item-1', expect.any(AbortSignal)],
  ]);
  expect(token).not.toHaveBeenCalled();
});
