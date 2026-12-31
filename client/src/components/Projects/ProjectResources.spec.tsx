import { useState } from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TChatProjectFile, TFile, TFileUpload } from 'librechat-data-provider';
import type * as ClientModule from '@librechat/client';
import type * as ReactModule from 'react';
import type { ReactNode } from 'react';
import { installSentinelObserver, reachListEnd } from 'test/sentinel';
import ProjectResources from './ProjectResources';

const mockUploadMutateAsync = jest.fn();
let mockStartupConfig: unknown = undefined;
const mockCanUseFileSearch = jest.fn(() => true);
const mockAddMutateAsync = jest.fn();
const mockRemoveMutateAsync = jest.fn();
const mockRefetch = jest.fn();
const mockShowToast = jest.fn();

let projectFilesState: TChatProjectFile[] = [];
let mockProjectQueryState = {
  data: projectFilesState as TChatProjectFile[] | undefined,
  isLoading: false,
  isError: false,
  refetch: mockRefetch,
};
let mockAvailableFilesState = {
  data: { pages: [{ files: [] as TFile[], nextCursor: null }] },
  isLoading: false,
  isFetching: false,
  isFetchingNextPage: false,
  hasNextPage: false,
  fetchNextPage: jest.fn(),
  isError: false,
  refetch: mockRefetch,
};

jest.mock('@librechat/client', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const actual = jest.requireActual<typeof ClientModule>('@librechat/client');
  return {
    ...actual,
    Spinner: () => React.createElement('span', { 'aria-hidden': true }),
    Alert: ({ children, role }: React.HTMLAttributes<HTMLDivElement>) =>
      React.createElement('div', { role }, children),
    FileUpload: React.forwardRef<
      HTMLInputElement,
      {
        accept?: string;
        children: ReactNode;
        handleFileChange: React.ChangeEventHandler<HTMLInputElement>;
      }
    >(({ accept, children, handleFileChange }, ref) =>
      React.createElement(
        React.Fragment,
        null,
        children,
        React.createElement('input', {
          ref,
          type: 'file',
          accept,
          'data-testid': 'project-upload-input',
          onChange: handleFileChange,
        }),
      ),
    ),
    OGDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? React.createElement(React.Fragment, null, children) : null,
    OGDialogContent: ({ children }: { children: ReactNode }) =>
      React.createElement('div', null, children),
    OGDialogHeader: ({ children }: { children: ReactNode }) =>
      React.createElement('div', null, children),
    OGDialogTitle: ({ children }: { children: ReactNode }) =>
      React.createElement('h2', null, children),
    OGDialogDescription: ({ children }: { children: ReactNode }) =>
      React.createElement('p', null, children),
    TooltipAnchor: ({ render }: { render: ReactNode }) => render,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useProjectFilesQuery: () => mockProjectQueryState,
  useProjectAvailableFilesInfiniteQuery: () => mockAvailableFilesState,
  useUploadFileMutation: () => ({ mutateAsync: mockUploadMutateAsync, isLoading: false }),
  useAddProjectFileMutation: () => ({ mutateAsync: mockAddMutateAsync, isLoading: false }),
  useRemoveProjectFileMutation: () => ({ mutateAsync: mockRemoveMutateAsync, isLoading: false }),
  useGetStartupConfig: () => ({ data: mockStartupConfig }),
}));

jest.mock('~/hooks', () => ({
  useAgentCapabilities: () => ({ fileSearchEnabled: true }),
  useGetAgentsConfig: () => ({ agentsConfig: { capabilities: ['file_search'] } }),
  useHasAccess: () => mockCanUseFileSearch(),
  useAuthContext: () => ({ user: { id: 'user-1' } }),
  useOnline: jest.requireActual('~/hooks/useOnline').default,
  useToolFavorites: () => ({ favoriteKeys: new Set(), toggle: jest.fn() }),
  useLocalize: () => (key: string, options?: Record<string, string | number | undefined>) => {
    const translations: Record<string, string> = {
      com_error_files_empty: 'Empty files are not allowed.',
      com_error_files_document_parser_limit: `This file exceeds the ${options?.[0] ?? ''} MB document parser limit. Try a shorter document.`,
      com_error_files_document_unreadable:
        "This document can't be read. It may be password-protected, damaged or too large.",
      com_error_files_upload: 'An error occurred while uploading the file.',
      com_error_files_upload_canceled: 'The file upload was canceled.',
      com_ui_add: 'Add',
      com_ui_none_yet: 'None yet',
      com_ui_project_add_files: 'Add files',
      com_ui_project_files: 'Reference files',
      com_ui_project_files_help: 'Files are searched',
      com_ui_project_files_retrieval_only: 'Retrieval only',
      com_ui_project_file_type_unsupported:
        'Project files use File Search, which only supports text and document files.',
      com_ui_project_upload_file: 'Upload file',
      com_ui_project_choose_file: 'Choose an existing file',
      com_ui_search_files: 'Search files',
      com_ui_project_file_processing: 'Processing',
      com_ui_project_file_failed: 'Upload failed',
      com_ui_project_file_unavailable: 'Unavailable',
      com_ui_project_file_attach_error: 'Could not add this file',
      com_ui_project_file_remove_error: 'Could not remove this file',
      com_ui_project_file_limit: 'This project can use up to {{count}} reference files.',
      com_ui_project_file_excess: `Could not add ${options?.count ?? ''} selected file(s)`,
      com_ui_project_files_error: 'Could not load project files',
      com_ui_project_file_usage: `${(options as { used?: string } | undefined)?.used ?? ''} of ${(options as { limit?: string } | undefined)?.limit ?? ''}`,
      com_ui_project_no_eligible_files: 'No eligible indexed files',
      com_ui_project_dismiss_upload: `Dismiss ${options?.name ?? ''} upload`,
      com_ui_retry: 'Retry',
      com_ui_loading: 'Loading',
      com_ui_load_more: 'Load more',
      com_ui_no_search_results: 'No results match your search',
    };
    return (translations[key] ?? key).replace('{{count}}', String(options?.count ?? ''));
  },
}));

function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={client}>
      <RecoilRoot>{children}</RecoilRoot>
    </QueryClientProvider>
  );
}

const project = { _id: 'project-1', fileCount: 0 };
const uploadedFile = {
  file_id: 'canonical-file-id',
  temp_file_id: 'different-temporary-id',
  filename: 'reference.txt',
  bytes: 10,
  embedded: true,
  context: 'message_attachment',
  type: 'text/plain',
} as unknown as TFileUpload;

function renderResources() {
  return render(<ProjectResources project={project} />, { wrapper: Providers });
}

describe('ProjectResources', () => {
  beforeEach(() => {
    installSentinelObserver();
    jest.clearAllMocks();
    projectFilesState = [];
    mockProjectQueryState = {
      data: projectFilesState,
      isLoading: false,
      isError: false,
      refetch: mockRefetch,
    };
    mockAvailableFilesState = {
      data: { pages: [{ files: [], nextCursor: null }] },
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      fetchNextPage: jest.fn(),
      isError: false,
      refetch: mockRefetch,
    };
    mockCanUseFileSearch.mockReturnValue(true);
    mockAddMutateAsync.mockResolvedValue({});
    mockRemoveMutateAsync.mockResolvedValue({});
  });

  it('renders loading, error, and empty states with recovery controls', () => {
    mockProjectQueryState = { ...mockProjectQueryState, isLoading: true };
    renderResources();
    expect(screen.getByRole('status')).toBeInTheDocument();
    cleanup();

    mockProjectQueryState = { ...mockProjectQueryState, isLoading: false, isError: true };
    renderResources();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load project files');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockRefetch).toHaveBeenCalled();
    cleanup();

    mockProjectQueryState = { ...mockProjectQueryState, isError: false };
    renderResources();
    expect(screen.getByText('None yet')).toBeInTheDocument();
  });

  it('uses the canonical upload identity and exposes pending and failed attempts', async () => {
    let resolveUpload: (file: TFileUpload) => void = () => undefined;
    mockUploadMutateAsync.mockImplementation(
      () => new Promise<TFileUpload>((resolve) => (resolveUpload = resolve)),
    );
    renderResources();
    const input = screen.getByTestId('project-upload-input');
    fireEvent.change(input, { target: { files: [new File(['x'], 'reference.txt')] } });
    expect(screen.getByText('Processing')).toBeInTheDocument();

    resolveUpload(uploadedFile);
    await waitFor(() =>
      expect(mockAddMutateAsync).toHaveBeenCalledWith({
        projectId: 'project-1',
        file_id: 'canonical-file-id',
      }),
    );
    await waitFor(() => expect(screen.queryByText('Processing')).not.toBeInTheDocument());

    mockUploadMutateAsync.mockRejectedValueOnce({
      message: 'unsafe internal upload detail',
      response: { data: { message: 'Images are not supported for File Search.' } },
    });
    fireEvent.change(input, { target: { files: [new File(['y'], 'failed.txt')] } });
    await waitFor(() =>
      expect(screen.getByText('Images are not supported for File Search.')).toBeInTheDocument(),
    );
    expect(screen.queryByText('unsafe internal upload detail')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss failed.txt upload' })).toBeInTheDocument();
  });
  it('restricts accepted types to file search and refuses images client-side without Retry', async () => {
    renderResources();
    const input = screen.getByTestId('project-upload-input');
    const acceptTokens = (input.getAttribute('accept') ?? '').split(',');
    expect(acceptTokens).toContain('.pdf');
    expect(acceptTokens).toContain('text/*');
    expect(acceptTokens).not.toContain('image/*');
    expect(acceptTokens).not.toContain('image/png');

    fireEvent.change(input, {
      target: { files: [new File(['png'], 'screenshot.png', { type: 'image/png' })] },
    });

    expect(
      await screen.findByText(
        'Project files use File Search, which only supports text and document files.',
      ),
    ).toBeInTheDocument();
    expect(mockUploadMutateAsync).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Dismiss screenshot.png upload' }),
    ).toBeInTheDocument();

    cleanup();
    mockStartupConfig = {
      projects: { files: { supportedMimeTypes: ['^application/pdf$', '^image/png$'] } },
    };
    try {
      renderResources();
      expect(screen.getByTestId('project-upload-input')).toHaveAttribute(
        'accept',
        '.pdf,application/pdf',
      );
    } finally {
      mockStartupConfig = undefined;
    }
  });

  it('refuses a file over the project size or type limits before uploading it', async () => {
    mockStartupConfig = {
      projects: { files: { fileSizeLimit: 1, supportedMimeTypes: ['^text/plain$'] } },
    };
    try {
      renderResources();
      const input = screen.getByTestId('project-upload-input');
      const big = new File(['x'], 'big.txt', { type: 'text/plain' });
      Object.defineProperty(big, 'size', { value: 2 * 1024 * 1024 });
      fireEvent.change(input, {
        target: { files: [big, new File(['y'], 'sheet.csv', { type: 'text/csv' })] },
      });

      expect(await screen.findByText('com_ui_project_file_too_large')).toBeInTheDocument();
      expect(screen.getByText('com_ui_project_file_type')).toBeInTheDocument();
      expect(mockUploadMutateAsync).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Dismiss big.txt upload' })).toBeInTheDocument();
    } finally {
      mockStartupConfig = undefined;
    }
  });

  it('refuses an empty file before uploading and localizes server error keys with params', async () => {
    mockUploadMutateAsync
      .mockRejectedValueOnce({
        response: { status: 422, data: { message: 'com_error_files_document_unreadable' } },
      })
      .mockRejectedValueOnce({
        response: {
          status: 413,
          data: { message: 'com_error_files_document_parser_limit', messageParams: { 0: 15 } },
        },
      });
    renderResources();
    const input = screen.getByTestId('project-upload-input');
    fireEvent.change(input, {
      target: {
        files: [
          new File([], 'empty.txt', { type: 'text/plain' }),
          new File(['bad'], 'locked.pdf', { type: 'application/pdf' }),
          new File(['big'], 'huge.pdf', { type: 'application/pdf' }),
        ],
      },
    });

    expect(await screen.findByText('Empty files are not allowed.')).toBeInTheDocument();
    expect(
      await screen.findByText(
        "This document can't be read. It may be password-protected, damaged or too large.",
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        'This file exceeds the 15 MB document parser limit. Try a shorter document.',
      ),
    ).toBeInTheDocument();
    expect(mockUploadMutateAsync).toHaveBeenCalledTimes(2);
  });

  it('says the project changed, not that it is full, when the attach lost a revision race', async () => {
    mockUploadMutateAsync.mockResolvedValue(uploadedFile);
    mockAddMutateAsync.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { code: 'CHAT_PROJECT_CONFLICT' } },
    });
    renderResources();
    fireEvent.change(screen.getByTestId('project-upload-input'), {
      target: { files: [new File(['x'], 'notes.txt')] },
    });

    expect(await screen.findByText('com_ui_project_file_conflict')).toBeInTheDocument();
  });

  it('reads the MIME type from the extension when the browser reports none', async () => {
    mockStartupConfig = { projects: { files: { supportedMimeTypes: ['^text/markdown$'] } } };
    mockUploadMutateAsync.mockResolvedValue(uploadedFile);
    try {
      renderResources();
      fireEvent.change(screen.getByTestId('project-upload-input'), {
        target: { files: [new File(['# Notes'], 'notes.md', { type: '' })] },
      });

      await waitFor(() => expect(mockUploadMutateAsync).toHaveBeenCalledTimes(1));
      expect(screen.queryByText('com_ui_project_file_type')).toBeNull();
    } finally {
      mockStartupConfig = undefined;
    }
  });

  it('leaves the last place to a valid file selected after a refused one', async () => {
    mockStartupConfig = {
      projects: { maxFiles: 1, files: { supportedMimeTypes: ['^text/plain$'] } },
    };
    mockUploadMutateAsync.mockResolvedValue(uploadedFile);
    try {
      renderResources();
      fireEvent.change(screen.getByTestId('project-upload-input'), {
        target: {
          files: [
            new File(['y'], 'sheet.csv', { type: 'text/csv' }),
            new File(['x'], 'notes.txt', { type: 'text/plain' }),
          ],
        },
      });

      await waitFor(() => expect(mockUploadMutateAsync).toHaveBeenCalledTimes(1));
      const formData = mockUploadMutateAsync.mock.calls[0][0] as FormData;
      expect((formData.get('file') as File).name).toBe('notes.txt');
    } finally {
      mockStartupConfig = undefined;
    }
  });

  it('reserves remaining capacity across overlapping multi-file selections', async () => {
    let finishFirstUpload!: (file: TFileUpload) => void;
    mockProjectQueryState = { ...mockProjectQueryState, data: undefined, isLoading: true };
    mockUploadMutateAsync
      .mockImplementationOnce(
        () => new Promise<TFileUpload>((resolve) => (finishFirstUpload = resolve)),
      )
      .mockResolvedValueOnce({ ...uploadedFile, file_id: 'second-canonical-id' });
    render(<ProjectResources project={{ ...project, fileCount: 48 }} />, { wrapper: Providers });
    const input = screen.getByTestId('project-upload-input');
    fireEvent.change(input, {
      target: {
        files: [
          new File(['a'], 'first.txt'),
          new File(['b'], 'second.txt'),
          new File(['c'], 'excess.txt'),
        ],
      },
    });
    fireEvent.change(input, { target: { files: [new File(['d'], 'another-excess.txt')] } });
    /** Uploads run concurrently, so the second file starts while the first is still in flight. */
    expect(mockUploadMutateAsync).toHaveBeenCalledTimes(2);
    expect(mockShowToast).toHaveBeenCalledTimes(2);
    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'Could not add 1 selected file(s)' }),
    );
    finishFirstUpload(uploadedFile);
    await waitFor(() => expect(mockAddMutateAsync).toHaveBeenCalledTimes(2));
    expect(mockUploadMutateAsync).toHaveBeenCalledTimes(2);
    expect(mockAddMutateAsync.mock.calls.map(([payload]) => payload.file_id).sort()).toEqual(
      [uploadedFile.file_id, 'second-canonical-id'].sort(),
    );
  });

  it.each(['Описание.md', '日本語.md', '100% done.md', 'a%20b.md'])(
    'percent-encodes the multipart filename of %s for the upload route to decode',
    async (filename) => {
      mockUploadMutateAsync.mockResolvedValue(uploadedFile);
      renderResources();
      fireEvent.change(screen.getByTestId('project-upload-input'), {
        target: { files: [new File(['x'], filename)] },
      });
      await waitFor(() => expect(mockUploadMutateAsync).toHaveBeenCalledTimes(1));
      const formData = mockUploadMutateAsync.mock.calls[0][0] as FormData;
      expect((formData.get('file') as File).name).toBe(encodeURIComponent(filename));
    },
  );

  it('retries a failed association without uploading another binary', async () => {
    mockUploadMutateAsync.mockResolvedValue(uploadedFile);
    mockAddMutateAsync.mockRejectedValueOnce({
      message: 'unsafe association detail',
      response: { status: 409, data: { error: 'Project file limit reached' } },
    });
    renderResources();
    fireEvent.change(screen.getByTestId('project-upload-input'), {
      target: { files: [new File(['x'], 'reference.txt')] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This project can use up to 50 reference files.',
    );
    expect(screen.queryByText('Project file limit reached')).not.toBeInTheDocument();
    expect(screen.queryByText('unsafe association detail')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Upload failed')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('Processing')).not.toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mockUploadMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockAddMutateAsync).toHaveBeenLastCalledWith({
      projectId: 'project-1',
      file_id: 'canonical-file-id',
    });
  });

  it('lists server-filtered files and preserves unit-bearing file sizes', async () => {
    mockProjectQueryState = {
      ...mockProjectQueryState,
      data: [
        { file_id: 'attached-id', filename: 'attached.txt', availability: 'ready' },
        { file_id: 'gone-id', availability: 'unavailable' },
      ],
    };
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [
              { ...uploadedFile, file_id: 'ready-id', filename: 'ready.txt', bytes: 12800 },
            ] as TFile[],
            nextCursor: null,
          },
        ],
      },
    };
    renderResources();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    expect(await screen.findByRole('button', { name: /ready.txt/ })).toHaveTextContent('12.5 KB');
  });

  it('separates an empty file history from a search that matches nothing', async () => {
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    expect(await screen.findByText('No eligible indexed files')).toBeInTheDocument();

    await user.type(screen.getByRole('searchbox', { name: 'Search files' }), 'invoice');
    expect(await screen.findByText('No results match your search')).toBeInTheDocument();
    expect(screen.queryByText('No eligible indexed files')).not.toBeInTheDocument();
  });

  it('omits the unreachable Images filter from the existing-file picker', async () => {
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [{ files: [{ ...uploadedFile, file_id: 'doc-id' }] as TFile[], nextCursor: null }],
      },
    };
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));

    expect(await screen.findByRole('button', { name: /reference\.txt/ })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'com_ui_composer_files_images' })).toBeNull();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('retries the page that failed, keeping the files already loaded', async () => {
    const firstPage = {
      files: [{ ...uploadedFile, file_id: 'first-id', filename: 'first.txt' }] as TFile[],
      nextCursor: null,
    };
    /* The next page fails: the query reports its error from then on. */
    const fetchNextPage = jest.fn(async () => {
      mockAvailableFilesState = { ...mockAvailableFilesState, isError: true };
      return { isError: true };
    });
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: { pages: [firstPage] },
      hasNextPage: true,
      fetchNextPage,
    };
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await screen.findByRole('button', { name: /first.txt/ });
    await reachListEnd();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load project files');
    expect(screen.getByRole('button', { name: /first.txt/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fetchNextPage).toHaveBeenCalledTimes(2);
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('forgets a page failure once the query recovers', async () => {
    const fetchNextPage = jest.fn(async () => {
      mockAvailableFilesState = { ...mockAvailableFilesState, isError: true };
      return { isError: true };
    });
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'first-id', filename: 'first.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
      hasNextPage: true,
      fetchNextPage,
    };
    const view = renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await screen.findByRole('button', { name: /first.txt/ });
    await reachListEnd();
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    /* The query recovers, then a refresh of the listed files fails. */
    mockAvailableFilesState = { ...mockAvailableFilesState, isError: false };
    view.rerender(<ProjectResources project={project} />);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    mockAvailableFilesState = { ...mockAvailableFilesState, isError: true };
    view.rerender(<ProjectResources project={project} />);

    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(mockRefetch).toHaveBeenCalled();
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('keeps the current search page failure when an earlier page request settles later', async () => {
    const settles: Array<(result: { isError: boolean }) => void> = [];
    const fetchNextPage = jest.fn(
      () =>
        new Promise<{ isError: boolean }>((resolve) => {
          settles.push(resolve);
        }),
    );
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'first-id', filename: 'first.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
      hasNextPage: true,
      fetchNextPage,
    };
    const view = renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await screen.findByRole('button', { name: /first.txt/ });
    await reachListEnd();
    await user.type(screen.getByRole('searchbox', { name: 'Search files' }), 'first');
    await reachListEnd();
    expect(fetchNextPage).toHaveBeenCalledTimes(2);

    /* The current search's page fails, then the earlier search's request succeeds. */
    mockAvailableFilesState = { ...mockAvailableFilesState, isError: true };
    settles[1]({ isError: true });
    await Promise.resolve();
    settles[0]({ isError: false });
    await Promise.resolve();
    view.rerender(<ProjectResources project={project} />);

    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(fetchNextPage).toHaveBeenCalledTimes(3);
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('keeps a search page failure after visiting another search', async () => {
    const fetchNextPage = jest.fn(async () => {
      mockAvailableFilesState = { ...mockAvailableFilesState, isError: true };
      return { isError: true };
    });
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'first-id', filename: 'first.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
      hasNextPage: true,
      fetchNextPage,
    };
    const view = renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await screen.findByRole('button', { name: /first.txt/ });
    await reachListEnd();
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    /* Another search loads fine; coming back finds the first search's page still missing. */
    const search = screen.getByRole('searchbox', { name: 'Search files' });
    await user.type(search, 'other');
    mockAvailableFilesState = { ...mockAvailableFilesState, isError: false };
    view.rerender(<ProjectResources project={project} />);
    /* Back on the first search, whose query still reports the failed page. */
    mockAvailableFilesState = { ...mockAvailableFilesState, isError: true };
    await user.clear(search);
    view.rerender(<ProjectResources project={project} />);

    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(fetchNextPage).toHaveBeenCalledTimes(2);
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('refetches the listed files when a refresh of them fails', async () => {
    const fetchNextPage = jest.fn();
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'first-id', filename: 'first.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
      hasNextPage: true,
      fetchNextPage,
      isError: true,
    };
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));

    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(mockRefetch).toHaveBeenCalled();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('names the file limit when attaching an existing file to a full project', async () => {
    mockAddMutateAsync.mockRejectedValueOnce({
      message: 'unsafe association detail',
      response: { status: 409, data: { error: 'Project file limit reached' } },
    });
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'ready-id', filename: 'ready.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
    };
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await user.click(await screen.findByRole('button', { name: /ready.txt/ }));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: 'This project can use up to 50 reference files.' }),
      ),
    );
  });

  it('keeps eligible existing files available when device upload is denied', async () => {
    mockCanUseFileSearch.mockReturnValue(false);
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'ready-id', filename: 'ready.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
    };
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    expect(screen.queryByRole('menuitem', { name: 'Upload file' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await user.click(await screen.findByRole('button', { name: /ready.txt/ }));
    expect(mockAddMutateAsync).toHaveBeenCalledWith({
      projectId: 'project-1',
      file_id: 'ready-id',
    });
  });

  it('shows the picker error card with Retry when a refresh fails over a cached empty list', async () => {
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: { pages: [{ files: [], nextCursor: null }] },
      isError: true,
    };
    renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No eligible files')).not.toBeInTheDocument();
  });

  it('keeps the picker sentinel inactive without a loading row during a refetch, then loads the next page once it settles', async () => {
    const fetchNextPage = jest.fn(async () => ({ isError: false }));
    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      data: {
        pages: [
          {
            files: [{ ...uploadedFile, file_id: 'first-id', filename: 'first.txt' }] as TFile[],
            nextCursor: null,
          },
        ],
      },
      hasNextPage: true,
      isFetching: true,
      isFetchingNextPage: false,
      fetchNextPage,
    };
    const view = renderResources();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add files' }));
    await user.click(screen.getByRole('menuitem', { name: 'Choose an existing file' }));
    await screen.findByRole('button', { name: /first.txt/ });

    expect(screen.queryByText('Loading')).not.toBeInTheDocument();
    await reachListEnd();
    expect(fetchNextPage).not.toHaveBeenCalled();

    mockAvailableFilesState = {
      ...mockAvailableFilesState,
      isFetching: false,
    };
    view.rerender(<ProjectResources project={project} />);
    await reachListEnd();
    expect(fetchNextPage).toHaveBeenCalledWith({ cancelRefetch: false });
  });
});
