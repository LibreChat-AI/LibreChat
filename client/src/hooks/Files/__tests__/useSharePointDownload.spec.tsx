import React from 'react';
import { dataService } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SharePointFile } from '~/data-provider/Files';
import useSharePointDownload from '../useSharePointDownload';

const mockShowToast = jest.fn();
jest.mock(
  '~/hooks/useLocalize',
  () => () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
);

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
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

afterEach(() => {
  jest.restoreAllMocks();
  mockShowToast.mockClear();
});

function setup() {
  const client = new QueryClient();
  return renderHook(() => useSharePointDownload(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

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
  const { result } = setup();

  await act(async () => {
    await expect(result.current.downloadSharePointFiles([attachment])).resolves.toHaveLength(1);
    await expect(result.current.downloadSharePointFiles([attachment])).resolves.toHaveLength(1);
  });

  expect(download.mock.calls).toEqual([
    ['drive-1', 'item-1', expect.any(AbortSignal)],
    ['drive-1', 'item-1', expect.any(AbortSignal)],
  ]);
  expect(token).not.toHaveBeenCalled();
  expect(mockShowToast).not.toHaveBeenCalled();
});

it('reports failure when the old server returns its HTML shell instead of an attachment', async () => {
  const download = jest.spyOn(dataService, 'downloadSharePointFile').mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    blob: jest.fn(),
  } as unknown as Response);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const onFile = jest.fn();
  const { result } = setup();

  await act(async () => {
    await expect(result.current.downloadSharePointFiles([attachment], onFile)).resolves.toEqual([]);
  });

  expect(download).toHaveBeenCalledTimes(1);
  expect(onFile).toHaveBeenCalledWith(attachment, null);
  expect(mockShowToast).toHaveBeenCalledTimes(1);
  expect(mockShowToast).toHaveBeenCalledWith({
    message: 'com_files_sharepoint_failed {"0":"notes.txt"}',
    status: 'error',
  });
});
