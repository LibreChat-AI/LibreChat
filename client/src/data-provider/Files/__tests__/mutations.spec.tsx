import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EToolResources, FileSources, QueryKeys } from 'librechat-data-provider';
import type { TFile, BatchFile } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useUploadFileMutation, useDeleteFilesMutation } from '../mutations';
import { useGetRecentFiles } from '../queries';

/**
 * The composer palette reads its "your files" section from
 * `[QueryKeys.files, 'recent', limit]`, a query that is only enabled while the
 * palette is open. These cover both halves of the staleness question: a file
 * arriving while the palette watches, and one arriving while it is shut.
 */

const mockGetFiles = jest.fn();
const mockUploadFile = jest.fn();
const mockDeleteFiles = jest.fn();
const mockToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getFiles: (...args: unknown[]) => mockGetFiles(...args),
      uploadFile: (...args: unknown[]) => mockUploadFile(...args),
      deleteFiles: (...args: unknown[]) => mockDeleteFiles(...args),
    },
  };
});

jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: mockToast }),
}));

jest.mock('~/hooks/useLocalize', () => () => (key: string) => key);

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../../Endpoints', () => ({
  useGetStartupConfig: () => ({ data: undefined }),
}));

const RECENT_LIMIT = 5;

const makeFile = (over: Partial<TFile> = {}): TFile =>
  ({
    user: 'user-1',
    file_id: 'file-old',
    filename: 'old.pdf',
    filepath: '/files/old.pdf',
    type: 'application/pdf',
    bytes: 1024,
    embedded: false,
    object: 'file',
    ...over,
  }) as TFile;

const createClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

const wrapperFor = (queryClient: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </RecoilRoot>
    );
  };

const renderPalette = (queryClient: QueryClient, initialOpen: boolean) =>
  renderHook(
    ({ open }: { open: boolean }) => ({
      recent: useGetRecentFiles(RECENT_LIMIT, { enabled: open }),
      upload: useUploadFileMutation(),
      remove: useDeleteFilesMutation(),
    }),
    { wrapper: wrapperFor(queryClient), initialProps: { open: initialOpen } },
  );

const uploadForm = (): FormData => {
  const body = new FormData();
  body.append('endpoint', 'openAI');
  return body;
};

describe('recent-files cache after file mutations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetFiles.mockResolvedValue([makeFile()]);
    mockDeleteFiles.mockResolvedValue({ message: 'deleted' });
  });

  it('keys the recent page separately from the full file list', async () => {
    const queryClient = createClient();
    const { result } = renderPalette(queryClient, true);

    await waitFor(() => expect(result.current.recent.data).toHaveLength(1));

    expect(mockGetFiles).toHaveBeenCalledWith({ limit: RECENT_LIMIT });
    expect(queryClient.getQueryData([QueryKeys.files, 'recent', RECENT_LIMIT])).toHaveLength(1);
    expect(queryClient.getQueryData([QueryKeys.files])).toBeUndefined();
  });

  it('refreshes the open palette when a file is uploaded onto the composer', async () => {
    const queryClient = createClient();
    const { result } = renderPalette(queryClient, true);

    await waitFor(() => expect(result.current.recent.data).toHaveLength(1));
    expect(mockGetFiles).toHaveBeenCalledTimes(1);

    const uploaded = makeFile({ file_id: 'file-new', filename: 'new.pdf' });
    mockUploadFile.mockResolvedValue(uploaded);
    mockGetFiles.mockResolvedValue([uploaded, makeFile()]);

    await act(async () => {
      await result.current.upload.mutateAsync(uploadForm());
    });

    await waitFor(() =>
      expect(result.current.recent.data?.map((file) => file.file_id)).toEqual([
        'file-new',
        'file-old',
      ]),
    );
    expect(mockGetFiles).toHaveBeenCalledTimes(2);
  });

  /* The palette component holds the disclosure button, so it stays mounted for
     the whole conversation and closing it only flips `enabled`. React Query
     refetches when a mounted observer goes from disabled to enabled over stale
     data, which is a different path from `refetchOnMount` and is why the
     invalidation above does not need a matching `setQueriesData`. */
  it('refreshes the palette on reopen when the upload landed while it was shut', async () => {
    const queryClient = createClient();
    const { result, rerender } = renderPalette(queryClient, true);

    await waitFor(() => expect(result.current.recent.data).toHaveLength(1));
    expect(mockGetFiles).toHaveBeenCalledTimes(1);

    rerender({ open: false });

    const uploaded = makeFile({ file_id: 'file-new', filename: 'new.pdf' });
    mockUploadFile.mockResolvedValue(uploaded);
    mockGetFiles.mockResolvedValue([uploaded, makeFile()]);

    await act(async () => {
      await result.current.upload.mutateAsync(uploadForm());
    });

    expect(mockGetFiles).toHaveBeenCalledTimes(1);

    rerender({ open: true });

    await waitFor(() =>
      expect(result.current.recent.data?.map((file) => file.file_id)).toEqual([
        'file-new',
        'file-old',
      ]),
    );
    expect(mockGetFiles).toHaveBeenCalledTimes(2);
  });

  it.each([
    { deletedFileIds: ['other'], failedFileIds: ['blocked'] },
    { deletedFileIds: [], failedFileIds: ['blocked', 'other'] },
  ])('reports mixed outcomes alongside setup advice for %j', async (outcome) => {
    mockDeleteFiles.mockResolvedValue({ ...outcome, blockedFileIds: ['blocked'] });
    const { result } = renderPalette(createClient(), false);
    await act(async () => {
      await result.current.remove.mutateAsync({
        files: ['blocked', 'other'].map((file_id) => ({
          file_id,
          filepath: '/files/' + file_id,
          embedded: false,
          source: FileSources.local,
        })),
      });
    });

    expect(mockToast).toHaveBeenCalledWith({
      status: 'error',
      message: 'com_ui_delete_partial_failure. com_files_delete_setup',
    });
  });

  it('drops a deleted file from the recent page while the palette is open', async () => {
    const queryClient = createClient();
    const { result } = renderPalette(queryClient, true);

    await waitFor(() => expect(result.current.recent.data).toHaveLength(1));

    mockGetFiles.mockResolvedValue([]);

    await act(async () => {
      await result.current.remove.mutateAsync({
        files: [{ file_id: 'file-old', filepath: '/files/old.pdf' } as BatchFile],
      });
    });

    await waitFor(() => expect(result.current.recent.data).toEqual([]));
    expect(mockGetFiles).toHaveBeenCalledTimes(2);
  });

  it('toasts Trash move and refreshes file caches when an agent file moves to Trash', async () => {
    const queryClient = createClient();
    let stored = [makeFile({ file_id: 'trashed-1' })];
    await queryClient.prefetchQuery([QueryKeys.files], async () => stored);
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    mockDeleteFiles.mockImplementation(async () => {
      stored = [];
      return {
        message: 'File associations removed successfully from agent',
        deletedFileIds: [],
        failedFileIds: [],
        trashedFileIds: ['trashed-1'],
      };
    });
    const { result } = renderPalette(queryClient, false);

    await act(async () => {
      await result.current.remove.mutateAsync({
        agent_id: 'agent-1',
        tool_resource: EToolResources.context,
        files: [{ file_id: 'trashed-1', filepath: '/files/old.pdf' } as BatchFile],
      });
    });

    expect(mockToast).toHaveBeenCalledWith({
      message: 'com_files_trashed',
      status: 'success',
    });
    await waitFor(() => expect(queryClient.getQueryData([QueryKeys.files])).toEqual([]));
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: [QueryKeys.trashedFiles] }),
    );
  });

  it('toasts removal and keeps the file cached when an agent file stays in the library', async () => {
    const queryClient = createClient();
    const kept = makeFile({ file_id: 'kept-1' });
    await queryClient.prefetchQuery([QueryKeys.files], async () => [kept]);
    mockDeleteFiles.mockResolvedValue({
      message: 'File associations removed successfully from agent',
      deletedFileIds: [],
      failedFileIds: [],
    });
    const { result } = renderPalette(queryClient, false);

    await act(async () => {
      await result.current.remove.mutateAsync({
        agent_id: 'agent-1',
        tool_resource: EToolResources.context,
        files: [{ file_id: 'kept-1', filepath: '/files/old.pdf' } as BatchFile],
      });
    });

    expect(mockToast).toHaveBeenCalledWith({
      message: 'com_ui_project_file_removed',
      status: 'success',
    });
    expect(queryClient.getQueryData([QueryKeys.files])).toEqual([kept]);
  });
});
