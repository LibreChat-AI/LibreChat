import React from 'react';
import { SIDE_CHAT_PANE } from '@librechat/chat/react';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
  megabyte,
  Constants,
  EToolResources,
  mergeFileConfig,
  EModelEndpoint,
  getEndpointFileConfig,
} from 'librechat-data-provider';
import type { ExtendedFile } from '~/common';
import { setFileSearchChoice, clearFileSearchChoices } from '~/utils/choices';

type MockUploadMutationOptions = {
  onSuccess?: (
    data: {
      temp_file_id: string;
      file_id: string;
      filepath: string;
      type: string;
      filename: string;
      source: string;
      embedded: boolean;
      llmDeliveryPath?: string;
      height?: number;
      width?: number;
      warning?: string;
    },
    body: FormData,
  ) => void;
  onError?: (error: unknown, body: FormData) => void;
};

/** Mirrors a browser that can (or cannot) decode the bytes it was handed. */
let mockImageDecodes = true;

beforeAll(() => {
  global.URL.createObjectURL = jest.fn(() => 'blob:mock-url');
  global.URL.revokeObjectURL = jest.fn();
  Object.defineProperty(global, 'Image', {
    writable: true,
    value: class {
      width = 640;
      height = 480;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      set src(_src: string) {
        queueMicrotask(() => (mockImageDecodes ? this.onload?.() : this.onerror?.()));
      }
    },
  });
});

let mockHeicModuleError: Error | undefined;
const mockShowToast = jest.fn();
const mockStartUploadWarning = jest.fn();
const mockSetFilesLoading = jest.fn();
const mockMutate = jest.fn();
let mockUploadSignal:
  | AbortSignal
  | null
  | ((body: FormData) => AbortSignal | undefined)
  | undefined;
let mockEphemeralAgent: { file_search?: boolean; execute_code?: boolean } = {};
const mockSetEphemeralAgent = jest.fn(
  (update: (previous: typeof mockEphemeralAgent) => typeof mockEphemeralAgent, _key?: string) => {
    mockEphemeralAgent = update(mockEphemeralAgent);
  },
);
let mockDownloadedFiles: File[] = [];
let mockDownloadError: Error | undefined;
let mockDownloadGate: Promise<void> | undefined;
const mockProcessFileForUpload = jest.fn(
  async (_file: File, _quality?: number, _onProgress?: (progress: number) => void) => _file,
);
const mockResizeImageIfNeeded = jest.fn(async (file: File) => ({ file, resized: false }));
const mockWaitForConfig = jest.fn((): Promise<void> => Promise.resolve());
const mockLocalize = jest.fn((key: string) => key);

const makeSizedFile = (name: string, type: string, size: number): File => {
  const file = new File(['content'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
};

let mockConversation: Record<string, string | boolean | null | undefined> = {};
let mockFileConfig: ReturnType<typeof mergeFileConfig> | null = null;
let mockIsConfigPending = false;
let mockIsTemporary = false;
let mockUploadOptions: MockUploadMutationOptions = {};

let mockAgentsMap: Record<string, unknown> = {};
let mockEndpointsConfig: Record<string, unknown> | undefined = undefined;
let mockAgentQueryData: Record<string, unknown> | undefined = undefined;
jest.mock('~/Providers/AgentsMapContext', () => ({
  useAgentsMapContext: () => mockAgentsMap,
}));

let mockPane = 0;
jest.mock('~/Providers/ChatContext', () => ({
  useChatContext: jest.fn(() => ({
    files: new Map(),
    setFiles: jest.fn(),
    setFilesLoading: mockSetFilesLoading,
    conversation: mockConversation,
    index: mockPane,
  })),
}));

jest.mock('@librechat/client', () => ({
  useToastContext: jest.fn(() => ({
    showToast: mockShowToast,
  })),
}));

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: jest.fn(() => mockEphemeralAgent),
  useRecoilCallback: jest.fn((callback) =>
    callback({ set: (atom, update) => mockSetEphemeralAgent(update, atom.key) }),
  ),
  useSetRecoilState: jest.fn(
    (atom: { key: string }) =>
      (update: (previous: typeof mockEphemeralAgent) => typeof mockEphemeralAgent) => {
        mockSetEphemeralAgent(update, atom.key);
      },
  ),
}));

jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({ isTemporary: mockIsTemporary }),
}));

jest.mock('~/store', () => ({
  __esModule: true,
  ephemeralAgentByConvoId: jest.fn((key: string) => ({ key })),
}));

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: jest.fn(() => ({
    getQueryData: jest.fn(),
    refetchQueries: jest.fn(),
  })),
}));

jest.mock('~/data-provider', () => ({
  useGetFileConfig: jest.fn(() => ({ data: mockFileConfig })),
  useGetEndpointsQuery: jest.fn(() => ({ data: mockEndpointsConfig })),
  useGetAgentByIdQuery: jest.fn(() => ({ data: mockAgentQueryData })),
  useUploadFileMutation: jest.fn(
    (opts: MockUploadMutationOptions, signal: typeof mockUploadSignal) => {
      mockUploadOptions = opts;
      mockUploadSignal = signal;
      return { mutate: mockMutate };
    },
  ),
}));

jest.mock('~/hooks/useLocalize', () => {
  const fn = jest.fn(() => mockLocalize) as jest.Mock & {
    TranslationKeys: Record<string, never>;
  };
  fn.TranslationKeys = {};
  return { __esModule: true, default: fn, TranslationKeys: {} };
});

/** Each picked file settles with the downloaded file at its position, or `null` past the end. */
jest.mock('../useSharePointDownload', () => ({
  __esModule: true,
  default: () => ({
    downloadSharePointFiles: async (
      files: unknown[],
      onFile?: (file: unknown, downloaded: File | null) => void,
    ) => {
      await mockDownloadGate;
      if (mockDownloadError) {
        throw mockDownloadError;
      }
      files.forEach((file, index) => onFile?.(file, mockDownloadedFiles[index] ?? null));
      return mockDownloadedFiles;
    },
  }),
}));

/** A file as the SharePoint picker hands it over. */
const picked = (name = 'search.txt') => ({
  id: name,
  name,
  size: 5,
  webUrl: `https://contoso.sharepoint.example/${name}`,
  driveId: 'drive-1',
  itemId: name,
});

jest.mock('../useDelayedUploadToast', () => ({
  useDelayedUploadToast: () => mockStartUploadWarning,
}));

jest.mock('~/utils/heicConverter', () => {
  if (mockHeicModuleError) {
    throw mockHeicModuleError;
  }
  return { processFileForUpload: mockProcessFileForUpload };
});

jest.mock('../useClientResize', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    isConfigPending: mockIsConfigPending,
    waitForConfig: mockWaitForConfig,
    resizeImageIfNeeded: mockResizeImageIfNeeded,
  })),
}));

const mockAddFile = jest.fn();
const mockReplaceFile = jest.fn();
const mockUpdateFileById = jest.fn();
const mockDeleteFileById = jest.fn();

jest.mock('../useUpdateFiles', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    addFile: mockAddFile,
    replaceFile: mockReplaceFile,
    updateFileById: mockUpdateFileById,
    deleteFileById: mockDeleteFileById,
  })),
}));

jest.mock('~/utils', () => {
  const { partitionUploads, validateFileSizes, validateFileLimit, validateFileDuplicates } =
    jest.requireActual('~/utils/files');
  return {
    logger: { log: jest.fn() },
    validateFiles: jest.fn(() => true),
    partitionUploads: jest.fn(partitionUploads),
    validateFileSizes: jest.fn(validateFileSizes),
    validateFileLimit: jest.fn(validateFileLimit),
    validateFileDuplicates: jest.fn(validateFileDuplicates),
    cachePreview: jest.fn(),
    getCachedPreview: jest.fn(() => undefined),
    removePreviewEntry: jest.fn(),
    retainFileDeletion: jest.fn(),
    loadPendingDiscardIds: jest.fn(() => []),
    storePendingDiscardIds: jest.fn(),
    storeCanceledAgentUpload: jest.fn(),
  };
});

const mockValidateFiles = jest.requireMock('~/utils').validateFiles;
const mockPartitionUploads = jest.requireMock('~/utils').partitionUploads;
const mockValidateFileSizes = jest.requireMock('~/utils').validateFileSizes;
const mockValidateFileLimit = jest.requireMock('~/utils').validateFileLimit;
const mockValidateFileDuplicates = jest.requireMock('~/utils').validateFileDuplicates;

describe('useFileHandling', () => {
  afterEach(() => {
    mockHeicModuleError = undefined;
    delete window.__lcRecoverStaleAssets;
    delete window.__lcStaleAssetRecoveryPending;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockValidateFiles.mockImplementation(() => true);
    mockPartitionUploads.mockImplementation(jest.requireActual('~/utils/files').partitionUploads);
    mockValidateFileSizes.mockImplementation(jest.requireActual('~/utils/files').validateFileSizes);
    mockValidateFileLimit.mockImplementation(jest.requireActual('~/utils/files').validateFileLimit);
    mockValidateFileDuplicates.mockImplementation(
      jest.requireActual('~/utils/files').validateFileDuplicates,
    );
    mockProcessFileForUpload.mockImplementation(async (file: File) => file);
    mockResizeImageIfNeeded.mockImplementation(async (file: File) => ({ file, resized: false }));
    mockWaitForConfig.mockResolvedValue(undefined);
    mockConversation = {};
    mockAgentsMap = {};
    mockEndpointsConfig = undefined;
    mockAgentQueryData = undefined;
    mockFileConfig = null;
    mockIsConfigPending = false;
    mockIsTemporary = false;
    mockImageDecodes = true;
    mockUploadOptions = {};
    mockEphemeralAgent = {};
    mockDownloadedFiles = [];
    mockDownloadError = undefined;
    mockDownloadGate = undefined;
    clearFileSearchChoices();
  });

  const loadHook = async () => (await import('../useFileHandling')).default;

  it('requests recovery for the caught HEIC helper import failure without starting an upload', async () => {
    mockHeicModuleError = new TypeError(
      'Failed to fetch dynamically imported module: /assets/heicConverter-old.js',
    );
    const recover = jest.fn(() => false);
    window.__lcRecoverStaleAssets = recover;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const useFileHandling = await loadHook();
    const { result } = renderHook(() => useFileHandling());
    await act(async () => {
      await result.current.handleFiles([new File(['heic'], 'photo.heic', { type: 'image/heic' })]);
    });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(mockMutate).not.toHaveBeenCalled();
    expect(mockDeleteFileById).toHaveBeenCalledTimes(1);
  });

  it('removes rejected provider audio and localizes the upload error before retry', async () => {
    const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const useFileHandling = await loadHook();
    const { result } = renderHook(() => useFileHandling());
    const recovery = jest.fn();
    await act(async () => {
      await result.current.handleFiles(
        [new File(['audio'], 'clip.wma', { type: 'audio/wma' })],
        undefined,
        { onError: recovery },
      );
    });
    const body = mockMutate.mock.calls[0][0] as FormData;
    const fileId = body.get('file_id');
    act(() =>
      mockUploadOptions.onError?.(
        {
          response: { status: 415, data: { message: 'com_error_files_provider_audio_format' } },
        },
        body,
      ),
    );
    expect(mockDeleteFileById).toHaveBeenCalledWith(fileId, expect.any(Function));
    await waitFor(() =>
      expect(mockLocalize).toHaveBeenCalledWith('com_error_files_provider_audio_format'),
    );
    expect(recovery).toHaveBeenCalledWith(fileId);
    await act(async () => {
      await result.current.handleFiles([new File(['audio'], 'clip.wav', { type: 'audio/wav' })]);
    });
    expect(mockMutate).toHaveBeenCalledTimes(2);
    consoleLog.mockRestore();
  });

  it.each([
    ['com_error_files_unsupported_text_encoding', 400],
    ['com_error_files_no_readable_text', 400],
    ['com_error_files_code_not_configured', 500],
    ['com_error_files_code_disabled', 403],
    ['com_error_files_file_search_disabled', 403],
    ['com_error_files_ocr_disabled', 403],
    ['com_error_files_context_disabled', 403],
    ['com_error_files_no_consumer', 415],
    ['com_error_files_no_agent_resource', 415],
    ['com_error_files_avatar_size_limit', 413],
    ['com_error_files_endpoint_size_limit', 413],
    ['com_error_files_extracted_text_limit', 413],
    ['com_error_files_document_parser_limit', 413],
    ['com_error_files_decompressed_size_limit', 413],
    ['com_error_files_presentation_decompressed', 413],
    ['com_error_files_presentation_decompressed_limit', 413],
    ['com_error_files_presentation_slide_limit', 413],
    ['com_error_files_document_unreadable', 422],
    ['com_error_files_documents_busy', 503],
    ['com_error_files_documents_unavailable', 503],
    ['com_error_files_invalid_image', 422],
    ['com_error_files_pictures_unavailable', 503],
  ])('shows the localized instructions for the upload error %s', async (message, status) => {
    const useFileHandling = await loadHook();
    const { result } = renderHook(() => useFileHandling());
    await act(async () => {
      await result.current.handleFiles([new File(['data'], 'menu.txt', { type: 'text/plain' })]);
    });
    const body = mockMutate.mock.calls[0][0] as FormData;
    mockLocalize.mockImplementation((key: string, params?: Record<string, string | number>) =>
      key === message ? `What to do next${params?.[0] != null ? ` (${params[0]})` : ''}` : key,
    );
    try {
      const messageParams = status === 413 ? { 0: 15 } : undefined;
      act(() =>
        mockUploadOptions.onError?.(
          { response: { status, data: { message, ...(messageParams && { messageParams }) } } },
          body,
        ),
      );
      await waitFor(() =>
        expect(mockShowToast).toHaveBeenCalledWith(
          expect.objectContaining({
            message: `menu.txt: What to do next${messageParams ? ' (15)' : ''}`,
            status: 'error',
          }),
        ),
      );
    } finally {
      mockLocalize.mockImplementation((key) => key);
    }
  });

  it('stages exact pasted text synchronously while config is pending and cancels without uploading', async () => {
    mockIsConfigPending = true;
    let release!: () => void;
    mockWaitForConfig.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const { default: useFileHandling, cancelUploads } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    const onAbort = jest.fn();
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.handleFiles(
        [new File(['exact paste'], 'pasted-text.txt', { type: 'text/plain' })],
        EToolResources.context,
        { fileId: 'queued-paste', pastedText: 'exact paste', onAbort },
      );
    });
    expect(mockAddFile).toHaveBeenCalledWith(
      expect.objectContaining({ file_id: 'queued-paste', pastedText: 'exact paste', progress: 0 }),
      expect.any(Function),
    );
    act(() => cancelUploads(['queued-paste']));
    expect(onAbort).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      expect(await pending).toBe(false);
    });
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('aborts only the selected request even when another hook owns the tray', async () => {
    const { default: useFileHandling, cancelUploads } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    await act(async () => {
      await result.current.handleFiles([new File(['a'], 'first.txt', { type: 'text/plain' })]);
      await result.current.handleFiles([new File(['b'], 'second.txt', { type: 'text/plain' })]);
    });
    const first = mockMutate.mock.calls[0][0] as FormData;
    const second = mockMutate.mock.calls[1][0] as FormData;
    expect(typeof mockUploadSignal).toBe('function');
    if (typeof mockUploadSignal !== 'function')
      throw new Error('Missing per-request signal resolver');
    const firstSignal = mockUploadSignal(first);
    const secondSignal = mockUploadSignal(second);
    expect(firstSignal?.aborted).toBe(false);
    expect(secondSignal?.aborted).toBe(false);
    act(() => cancelUploads([first.get('file_id') as string]));
    expect(firstSignal?.aborted).toBe(true);
    expect(mockUploadSignal(first)).toBe(firstSignal);
    expect(secondSignal?.aborted).toBe(false);
  });

  it('keeps reconciliation identity after a real transport abort with no success response', async () => {
    const { default: useFileHandling, cancelUploads } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    const onError = jest.fn();
    await act(async () =>
      result.current.handleFiles(
        [new File(['paste'], 'pasted-text.txt', { type: 'text/plain' })],
        EToolResources.context,
        { fileId: 'aborted-paste', pastedText: 'paste', onError },
      ),
    );
    const body = mockMutate.mock.calls[0][0] as FormData;
    act(() => cancelUploads(['aborted-paste']));
    act(() => mockUploadOptions.onError?.({ code: 'ERR_CANCELED' }, body));
    expect(onError).not.toHaveBeenCalled();
    expect(jest.requireMock('~/utils').storePendingDiscardIds).toHaveBeenCalledTimes(1);
    expect(jest.requireMock('~/utils').storePendingDiscardIds).toHaveBeenCalledWith(0, [
      'aborted-paste',
    ]);
  });

  describe('an ordinary file whose upload is under way', () => {
    const upload = async () => {
      const { default: useFileHandling, clearUploadRecovery } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandling());
      await act(async () =>
        result.current.handleFiles([new File(['text'], 'notes.txt', { type: 'text/plain' })]),
      );
      const body = mockMutate.mock.calls[0][0] as FormData;
      const answer = () =>
        act(() =>
          mockUploadOptions.onSuccess?.(
            {
              temp_file_id: fileId,
              file_id: 'stored',
              filepath: '/uploads/stored.txt',
              type: 'text/plain',
              filename: 'notes.txt',
              source: 'local',
              embedded: false,
            },
            body,
          ),
        );
      const fileId = body.get('file_id') as string;
      return { result, fileId, body, answer, clearUploadRecovery };
    };
    const utils = () => jest.requireMock('~/utils');

    it('is marked for deletion when the person cancels it', async () => {
      const { result, fileId, answer } = await upload();
      act(() => result.current.abortUpload(fileId));
      expect(utils().storePendingDiscardIds).toHaveBeenCalledWith(0, [fileId]);
      answer();
      expect(utils().retainFileDeletion).toHaveBeenCalledWith(
        expect.objectContaining({ file_id: 'stored', filepath: '/uploads/stored.txt' }),
      );
    });

    it('is marked where the mounted cleanup looks when it was in the side chat', async () => {
      mockPane = SIDE_CHAT_PANE;
      const { result, fileId } = await upload();
      act(() => result.current.abortUpload(fileId));
      mockPane = 0;
      expect(utils().storePendingDiscardIds).toHaveBeenCalledWith(0, [fileId]);
    });

    it('is remembered with its agent when it was for one', async () => {
      const { default: useFileHandling } = await import('../useFileHandling');
      const agent = { agent_id: 'agent_1', tool_resource: EToolResources.file_search };
      const { result } = renderHook(() => useFileHandling({ additionalMetadata: agent }));
      await act(async () =>
        result.current.handleFiles([new File(['text'], 'notes.txt', { type: 'text/plain' })]),
      );
      const fileId = (mockMutate.mock.calls[0][0] as FormData).get('file_id') as string;
      act(() => result.current.abortUpload(fileId));
      expect(utils().storeCanceledAgentUpload).toHaveBeenCalledWith(fileId, agent);
    });

    it('is kept when the composer only leaves it', async () => {
      const { fileId, answer, clearUploadRecovery } = await upload();
      act(() => clearUploadRecovery(fileId));
      answer();
      expect(utils().storePendingDiscardIds).not.toHaveBeenCalled();
      expect(utils().retainFileDeletion).not.toHaveBeenCalled();
    });

    it('is kept when the connection is lost', async () => {
      const { body } = await upload();
      act(() => mockUploadOptions.onError?.(new Error('Network Error'), body));
      expect(utils().storePendingDiscardIds).not.toHaveBeenCalled();
    });
  });

  it('keeps an edited source local when its original request fails', async () => {
    const {
      default: useFileHandling,
      retainPasteUpload,
      clearUploadRecovery,
      hasInFlightUpload,
    } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    const onError = jest.fn();
    const onRecoveryTransferred = jest.fn();
    await act(async () =>
      result.current.handleFiles(
        [new File(['original'], 'pasted-text.txt', { type: 'text/plain' })],
        EToolResources.context,
        { fileId: 'edited-source', pastedText: 'original', onError, onRecoveryTransferred },
      ),
    );
    const body = mockMutate.mock.calls[0][0] as FormData;
    act(() => {
      retainPasteUpload(['edited-source']);
      retainPasteUpload(['edited-source']);
      mockUploadOptions.onError?.(new Error('source request failed'), body);
    });
    expect(onRecoveryTransferred).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(mockDeleteFileById).not.toHaveBeenCalled();
    expect(hasInFlightUpload('edited-source')).toBe(false);
    act(() => clearUploadRecovery('edited-source'));
    expect(mockDeleteFileById).toHaveBeenCalledWith('edited-source', expect.any(Function));
  });

  it('keeps a source fallback when validation rejects it after editing began', async () => {
    mockIsConfigPending = true;
    let release!: () => void;
    mockWaitForConfig.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const {
      default: useFileHandling,
      retainPasteUpload,
      clearUploadRecovery,
      hasInFlightUpload,
    } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    const onRecoveryTransferred = jest.fn();
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.handleFiles(
        [new File(['original'], 'pasted-text.txt', { type: 'text/plain' })],
        EToolResources.context,
        { fileId: 'queued-source', pastedText: 'original', onRecoveryTransferred },
      );
      retainPasteUpload(['queued-source']);
    });
    mockValidateFiles.mockReturnValueOnce(false);
    await act(async () => {
      release();
      expect(await pending).toBe(false);
    });
    expect(onRecoveryTransferred).toHaveBeenCalledTimes(1);
    expect(mockMutate).not.toHaveBeenCalled();
    expect(mockDeleteFileById).not.toHaveBeenCalled();
    expect(hasInFlightUpload('queued-source')).toBe(false);
    act(() => clearUploadRecovery('queued-source'));
    expect(mockDeleteFileById).toHaveBeenCalledWith('queued-source', expect.any(Function));
  });

  it('does not retain a failed source in a composer that no longer owns it', async () => {
    let isCurrent = true;
    const {
      default: useFileHandling,
      retainPasteUpload,
      clearUploadRecovery,
    } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    await act(async () =>
      result.current.handleFiles(
        [new File(['original'], 'pasted-text.txt', { type: 'text/plain' })],
        EToolResources.context,
        { fileId: 'stale-source', pastedText: 'original', isCurrent: () => isCurrent },
      ),
    );
    const body = mockMutate.mock.calls[0][0] as FormData;
    act(() => {
      retainPasteUpload(['stale-source']);
      isCurrent = false;
      mockUploadOptions.onError?.(new Error('source request failed'), body);
    });
    expect(mockDeleteFileById).toHaveBeenCalledWith('stale-source', expect.any(Function));
    act(() => clearUploadRecovery('stale-source'));
  });

  it('retains a late successful response for cleanup after its paste was sent inline', async () => {
    const { default: useFileHandling, cancelUploads } = await import('../useFileHandling');
    const { result } = renderHook(() => useFileHandling());
    await act(async () => {
      await result.current.handleFiles(
        [new File(['paste'], 'pasted-text.txt', { type: 'text/plain' })],
        EToolResources.context,
        { fileId: 'late-paste', pastedText: 'paste' },
      );
    });
    const body = mockMutate.mock.calls[0][0] as FormData;
    act(() => cancelUploads(['late-paste']));
    expect(jest.requireMock('~/utils').storePendingDiscardIds).toHaveBeenCalledWith(0, [
      'late-paste',
    ]);
    act(() =>
      mockUploadOptions.onSuccess?.(
        {
          temp_file_id: 'late-paste',
          file_id: 'orphan',
          filepath: '/uploads/orphan.txt',
          type: 'text/plain',
          filename: 'pasted-text.txt',
          source: 'local',
          embedded: false,
        },
        body,
      ),
    );
    expect(jest.requireMock('~/utils').retainFileDeletion).toHaveBeenCalledWith(
      expect.objectContaining({ file_id: 'orphan', filepath: '/uploads/orphan.txt' }),
    );
    expect(mockUpdateFileById).not.toHaveBeenCalled();
  });

  describe('endpointOverride', () => {
    it('clears the loading state when file validation throws', async () => {
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      mockValidateFiles.mockImplementationOnce(() => {
        throw new Error('invalid file config');
      });

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([new File(['hello'], 'test.txt', { type: 'text/plain' })]);
      });

      expect(mockSetFilesLoading).toHaveBeenCalledWith(false);
      expect(mockMutate).not.toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it('uploads non-HEIC images without running HEIC conversion', async () => {
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      const imageFile = new File(['maybe-heic'], 'photo.jpg', { type: 'image/jpeg' });

      await act(async () => {
        await result.current.handleFiles([imageFile]);
      });

      expect(mockProcessFileForUpload).not.toHaveBeenCalled();
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('waits for a pending resize config before processing an upload', async () => {
      let resolveConfig: () => void = () => undefined;
      mockIsConfigPending = true;
      mockWaitForConfig.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveConfig = resolve;
          }),
      );
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      const imageFile = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });
      let handlingPromise: Promise<boolean> = Promise.resolve(false);

      await act(async () => {
        handlingPromise = result.current.handleFiles([imageFile]);
        await Promise.resolve();
      });

      expect(mockWaitForConfig).toHaveBeenCalledTimes(1);
      expect(mockValidateFiles).not.toHaveBeenCalled();
      expect(mockResizeImageIfNeeded).not.toHaveBeenCalled();
      expect(mockMutate).not.toHaveBeenCalled();

      await act(async () => {
        resolveConfig();
        await handlingPromise;
        await Promise.resolve();
      });

      expect(mockValidateFiles).toHaveBeenCalledTimes(1);
      expect(mockResizeImageIfNeeded).toHaveBeenCalledWith(imageFile);
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('abandons a waiting upload when its composer is gone', async () => {
      let resolveConfig: () => void = () => undefined;
      mockIsConfigPending = true;
      mockWaitForConfig.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveConfig = resolve;
          }),
      );
      const { default: useFileHandling, hasInFlightUpload } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandling());
      const pastedFile = makeSizedFile('pasted-text.txt', 'text/plain', 4096);
      let composerIsCurrent = true;
      let handlingPromise: Promise<boolean> = Promise.resolve(false);

      await act(async () => {
        handlingPromise = result.current.handleFiles([pastedFile], undefined, {
          fileId: 'paste-1',
          shouldCommit: () => composerIsCurrent,
        });
        await Promise.resolve();
      });

      expect(hasInFlightUpload('paste-1')).toBe(true);
      composerIsCurrent = false;
      let accepted: boolean | undefined;

      await act(async () => {
        resolveConfig();
        accepted = await handlingPromise;
      });

      expect(accepted).toBe(false);
      expect(hasInFlightUpload('paste-1')).toBe(false);
      expect(mockValidateFiles).not.toHaveBeenCalled();
      expect(mockMutate).not.toHaveBeenCalled();
      expect(mockSetFilesLoading).toHaveBeenCalledWith(false);
    });

    it('processes uploads when a resize config error has settled', async () => {
      mockIsConfigPending = false;
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      const imageFile = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });

      await act(async () => {
        await result.current.handleFiles([imageFile]);
        await Promise.resolve();
      });

      expect(mockWaitForConfig).not.toHaveBeenCalled();
      expect(mockResizeImageIfNeeded).toHaveBeenCalledWith(imageFile);
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('accepts an image that resizing brings under the individual size limit', async () => {
      mockFileConfig = mergeFileConfig({
        endpoints: { default: { fileSizeLimit: 5 } },
      });
      const originalFile = makeSizedFile('photo.jpg', 'image/jpeg', 6 * megabyte);
      const resizedFile = makeSizedFile('photo.jpg', 'image/jpeg', 4 * megabyte);
      mockResizeImageIfNeeded.mockResolvedValueOnce({ file: resizedFile, resized: true });
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([originalFile]);
        await Promise.resolve();
      });

      expect(mockValidateFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          fileList: [originalFile],
          skipSizeValidation: true,
        }),
      );
      expect(mockValidateFileSizes).toHaveBeenCalledWith(
        expect.objectContaining({ fileList: [resizedFile] }),
      );
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('rejects an image still at the individual size limit after resizing', async () => {
      jest.useFakeTimers();
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 5 } },
        });
        const originalFile = makeSizedFile('photo.jpg', 'image/jpeg', 6 * megabyte);
        const resizedFile = makeSizedFile('photo.jpg', 'image/jpeg', 5 * megabyte);
        mockResizeImageIfNeeded.mockResolvedValueOnce({ file: resizedFile, resized: true });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([originalFile]);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockValidateFileSizes).toHaveBeenCalledWith(
          expect.objectContaining({ fileList: [resizedFile] }),
        );
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_size_limit', {
          0: '5',
          1: 'photo.jpg',
        });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('uploads the files under the limit when one of them is oversized', async () => {
      jest.useFakeTimers();
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        const batch = [
          makeSizedFile('small.txt', 'text/plain', 1 * megabyte),
          makeSizedFile('huge.txt', 'text/plain', 21 * megabyte),
          makeSizedFile('medium.txt', 'text/plain', 5 * megabyte),
        ];
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles(batch);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(true);
        expect(mockMutate).toHaveBeenCalledTimes(2);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_skipped_size', {
          0: '20',
          1: 'huge.txt',
        });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_skipped_size',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('names every oversized file it skipped', async () => {
      jest.useFakeTimers();
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        const batch = [
          makeSizedFile('huge.txt', 'text/plain', 21 * megabyte),
          makeSizedFile('small.txt', 'text/plain', 1 * megabyte),
          makeSizedFile('massive.txt', 'text/plain', 40 * megabyte),
        ];
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles(batch);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_skipped_size', {
          0: '20',
          1: 'huge.txt, massive.txt',
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('uploads the rest of a batch when one file has an unsupported type', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        mockValidateFiles.mockImplementation(jest.requireActual('~/utils/files').validateFiles);
        const batch = [
          makeSizedFile('photo.png', 'image/png', 1 * megabyte),
          makeSizedFile('setup.exe', 'application/x-msdownload', 1 * megabyte),
          makeSizedFile('notes.txt', 'text/plain', 1 * megabyte),
        ];
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles(batch);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(true);
        expect(mockMutate).toHaveBeenCalledTimes(2);
        const uploadedNames = mockMutate.mock.calls.map(
          ([body]) => (body.get('file') as File).name,
        );
        expect(uploadedNames.sort()).toEqual(['notes.txt', 'photo.png']);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_skipped_type', {
          0: 'setup.exe',
        });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_skipped_type',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('rejects the whole batch when nothing in it has a supported type', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        mockValidateFiles.mockImplementation(jest.requireActual('~/utils/files').validateFiles);
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles([
            makeSizedFile('setup.exe', 'application/x-msdownload', 1 * megabyte),
            makeSizedFile('run.exe', 'application/x-msdownload', 2 * megabyte),
          ]);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(false);
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockLocalize).not.toHaveBeenCalledWith(
          'com_error_files_skipped_type',
          expect.anything(),
        );
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_unsupported_type', {
          0: 'application/x-msdownload',
        });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_unsupported_type',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not let an unsupported file spend the last file limit slot', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileLimit: 2, fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        mockValidateFiles.mockImplementation(jest.requireActual('~/utils/files').validateFiles);
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('attached.txt', 'text/plain', 1 * megabyte),
          ]);
          await Promise.resolve();
        });
        expect(mockMutate).toHaveBeenCalledTimes(1);

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles([
            makeSizedFile('setup.exe', 'application/x-msdownload', 1 * megabyte),
            makeSizedFile('valid.txt', 'text/plain', 2 * megabyte),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(true);
        expect(mockMutate).toHaveBeenCalledTimes(2);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_skipped_type', {
          0: 'setup.exe',
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not announce skipped unsupported files when the batch is rejected by total size', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 7 } },
        });
        mockValidateFiles.mockImplementation(jest.requireActual('~/utils/files').validateFiles);
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles([
            makeSizedFile('setup.exe', 'application/x-msdownload', 1 * megabyte),
            makeSizedFile('one.txt', 'text/plain', 4 * megabyte),
            makeSizedFile('two.txt', 'text/plain', 4 * megabyte),
          ]);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(false);
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockLocalize).not.toHaveBeenCalledWith(
          'com_error_files_skipped_type',
          expect.anything(),
        );
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_total_size_limit', { 0: '7' });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_total_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('reports an unsupported type error when client processing produces a disallowed MIME type', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: {
            default: {
              fileSizeLimit: 20,
              totalSizeLimit: 500,
              supportedMimeTypes: ['^image/png$'],
            },
          },
        });
        mockValidateFiles.mockImplementation(jest.requireActual('~/utils/files').validateFiles);
        mockResizeImageIfNeeded.mockResolvedValueOnce({
          file: makeSizedFile('photo.webp', 'image/webp', 1 * megabyte),
          resized: true,
        });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles([
            makeSizedFile('photo.png', 'image/png', 2 * megabyte),
          ]);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(false);
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_unsupported_type', {
          0: 'image/webp',
        });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_unsupported_type',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('uploads the rest of a batch when one file duplicates an attachment', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        const alreadyAttached = makeSizedFile('report.txt', 'text/plain', 1 * megabyte);
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([alreadyAttached]);
          await Promise.resolve();
        });
        expect(mockMutate).toHaveBeenCalledTimes(1);

        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('report.txt', 'text/plain', 1 * megabyte),
            makeSizedFile('notes.txt', 'text/plain', 2 * megabyte),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockMutate).toHaveBeenCalledTimes(2);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_skipped_dupe', {
          0: 'report.txt',
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the toast that lists several errors open until it is dismissed', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('report.txt', 'text/plain', 1 * megabyte),
          ]);
          await Promise.resolve();
        });
        /** A duplicate and an oversized file are both skipped, so the batch reports two errors. */
        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('report.txt', 'text/plain', 1 * megabyte),
            makeSizedFile('huge.txt', 'text/plain', 21 * megabyte),
            makeSizedFile('notes.txt', 'text/plain', 2 * megabyte),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_skipped_dupe\n• com_error_files_skipped_size\n',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not announce skipped files when the batch is rejected anyway', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 20, totalSizeLimit: 7 } },
        });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('attached.txt', 'text/plain', 1 * megabyte),
          ]);
          await Promise.resolve();
        });
        expect(mockMutate).toHaveBeenCalledTimes(1);

        mockLocalize.mockClear();
        /** The duplicate drops out, but what is left still busts the total, so nothing uploads. */
        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('attached.txt', 'text/plain', 1 * megabyte),
            makeSizedFile('one.txt', 'text/plain', 4 * megabyte),
            makeSizedFile('two.txt', 'text/plain', 4 * megabyte),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(mockLocalize).not.toHaveBeenCalledWith(
          'com_error_files_skipped_dupe',
          expect.anything(),
        );
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_total_size_limit', { 0: '7' });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_total_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not let an oversized file spend the last file limit slot', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileLimit: 2, fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('attached.txt', 'text/plain', 1 * megabyte),
          ]);
          await Promise.resolve();
        });
        expect(mockMutate).toHaveBeenCalledTimes(1);

        /** One slot is left, so counting the oversized file would reject the valid one with it. */
        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles([
            makeSizedFile('huge.txt', 'text/plain', 21 * megabyte),
            makeSizedFile('valid.txt', 'text/plain', 2 * megabyte),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(true);
        expect(mockMutate).toHaveBeenCalledTimes(2);
        expect(mockMutate.mock.calls[1][0].get('file').name).toBe('valid.txt');
        /** The count sees the survivors, not the selection it was picked from. */
        const [countedAgainst] = mockValidateFileLimit.mock.calls.at(-1) ?? [];
        expect(countedAgainst?.fileList.map((file: File) => file.name)).toEqual(['valid.txt']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('counts only the files it will upload against the file limit', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileLimit: 2, fileSizeLimit: 20, totalSizeLimit: 500 } },
        });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('report.txt', 'text/plain', 1 * megabyte),
          ]);
          await Promise.resolve();
        });

        mockValidateFiles.mockClear();
        await act(async () => {
          await result.current.handleFiles([
            makeSizedFile('report.txt', 'text/plain', 1 * megabyte),
            makeSizedFile('notes.txt', 'text/plain', 2 * megabyte),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        /** The duplicate is dropped before the count check, so it never spends a slot. */
        const [{ fileList: counted }] = mockValidateFiles.mock.calls[0];
        expect(counted.map((file: File) => file.name)).toEqual(['notes.txt']);
        expect(mockMutate).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('still applies the total size limit to the files left after a skip', async () => {
      jest.useFakeTimers();
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 10, totalSizeLimit: 7 } },
        });
        const batch = [
          makeSizedFile('huge.txt', 'text/plain', 21 * megabyte),
          makeSizedFile('one.txt', 'text/plain', 4 * megabyte),
          makeSizedFile('two.txt', 'text/plain', 4 * megabyte),
        ];
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        let accepted: boolean | undefined;
        await act(async () => {
          accepted = await result.current.handleFiles(batch);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(accepted).toBe(false);
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_total_size_limit', { 0: '7' });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_total_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('applies the total size limit to the complete transformed batch', async () => {
      jest.useFakeTimers();
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 10, totalSizeLimit: 7 } },
        });
        const originals = [
          makeSizedFile('one.jpg', 'image/jpeg', 6 * megabyte),
          makeSizedFile('two.jpg', 'image/jpeg', 6 * megabyte),
        ];
        const resizedFiles = [
          makeSizedFile('one.jpg', 'image/jpeg', 4 * megabyte),
          makeSizedFile('two.jpg', 'image/jpeg', 4 * megabyte),
        ];
        mockResizeImageIfNeeded
          .mockResolvedValueOnce({ file: resizedFiles[0], resized: true })
          .mockResolvedValueOnce({ file: resizedFiles[1], resized: true });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles(originals);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockValidateFileSizes).toHaveBeenCalledWith(
          expect.objectContaining({ fileList: resizedFiles }),
        );
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_total_size_limit', { 0: '7' });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_total_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it.each([
      { fileLimit: 1, totalSizeLimit: 500 },
      { fileLimit: 10, totalSizeLimit: 7 },
    ])('counts an existing pending upload against a fresh paste: %j', async (limits) => {
      mockFileConfig = mergeFileConfig({ endpoints: { default: limits } });
      const ordinary = makeSizedFile('ordinary.txt', 'text/plain', 4 * megabyte);
      const paste = makeSizedFile('pasted-text.txt', 'text/plain', 4 * megabyte);
      const sharedState = {
        files: new Map([
          [
            'ordinary-upload',
            {
              file_id: 'ordinary-upload',
              file: ordinary,
              filename: ordinary.name,
              type: ordinary.type,
              size: ordinary.size,
              progress: 0.2,
            },
          ],
        ]),
        setFiles: jest.fn(),
        setFilesLoading: mockSetFilesLoading,
      };
      const { useFileHandlingNoChatContext } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandlingNoChatContext(undefined, sharedState));
      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleFiles([paste], EToolResources.context, {
          fileId: 'fresh-paste',
          pastedText: 'exact text',
        });
      });
      expect(accepted).toBe(false);
      expect(mockMutate).not.toHaveBeenCalled();
      expect(mockPartitionUploads).toHaveBeenCalledWith(
        expect.objectContaining({
          files: new Map([
            ['ordinary-upload', expect.objectContaining({ file_id: 'ordinary-upload' })],
          ]),
        }),
      );
    });

    it('validates a replacement without counting the source attachment', async () => {
      mockFileConfig = mergeFileConfig({
        endpoints: { default: { fileLimit: 1, totalSizeLimit: 7 } },
      });
      const source = makeSizedFile('original.txt', 'text/plain', 4 * megabyte);
      const replacement = makeSizedFile('replacement.txt', 'text/plain', 4 * megabyte);
      const sharedState = {
        files: new Map([
          [
            'source-file',
            {
              file_id: 'source-file',
              file: source,
              filename: source.name,
              type: source.type,
              size: source.size,
              progress: 1,
            },
          ],
        ]),
        setFiles: jest.fn(),
        setFilesLoading: mockSetFilesLoading,
      };
      const { useFileHandlingNoChatContext } = await import('../useFileHandling');
      const menu = renderHook(() => useFileHandlingNoChatContext(undefined, sharedState));

      let accepted = false;
      await act(async () => {
        accepted = await menu.result.current.handleFiles([replacement], undefined, {
          replacesFileId: 'source-file',
        });
      });

      expect(accepted).toBe(true);
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('uploads a held file under its chip without counting held chips against the file limit', async () => {
      mockValidateFiles.mockImplementation(jest.requireActual('~/utils/files').validateFiles);
      mockFileConfig = mergeFileConfig({ endpoints: { default: { fileLimit: 1 } } });
      const { useFileHandlingNoChatContext } = await import('../useFileHandling');
      const { result, rerender } = renderHook(
        ({ files }: { files: Map<string, ExtendedFile> }) =>
          useFileHandlingNoChatContext(undefined, {
            files,
            setFiles: jest.fn(),
            setFilesLoading: mockSetFilesLoading,
          }),
        { initialProps: { files: new Map<string, ExtendedFile>() } },
      );

      const [held, waiting] = result.current.holdFiles([
        { filename: 'report.txt', type: 'text/plain', size: 5 },
        { filename: 'notes.txt', type: 'text/plain', size: 5 },
      ]);
      const chips = mockAddFile.mock.calls.map(([chip]) => chip as ExtendedFile);
      expect(chips[0]).toMatchObject({ filename: 'report.txt', progress: 0 });
      rerender({ files: new Map(chips.map((chip) => [chip.file_id, chip])) });

      let accepted = false;
      await act(async () => {
        accepted = await held.attach(new File(['hello'], 'report.txt', { type: 'text/plain' }));
      });
      act(() => waiting.drop());

      expect(accepted).toBe(true);
      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect((mockMutate.mock.calls[0][0] as FormData).get('file_id')).toBe(chips[0].file_id);
    });

    it('drops a held file whose chip was removed before it arrived', async () => {
      const { useFileHandlingNoChatContext, clearUploadRecovery } = await import(
        '../useFileHandling'
      );
      const { result } = renderHook(() =>
        useFileHandlingNoChatContext(undefined, {
          files: new Map(),
          setFiles: jest.fn(),
          setFilesLoading: mockSetFilesLoading,
        }),
      );
      const [held] = result.current.holdFiles([
        { filename: 'report.txt', type: 'text/plain', size: 5 },
      ]);
      const chip = mockAddFile.mock.calls[0][0] as ExtendedFile;

      /** What the chip's remove button does for an upload in flight. */
      act(() => clearUploadRecovery(chip.file_id));
      let accepted = true;
      await act(async () => {
        accepted = await held.attach(new File(['hello'], 'report.txt', { type: 'text/plain' }));
      });

      expect(mockDeleteFileById).toHaveBeenCalledWith(chip.file_id, expect.any(Function));
      expect(accepted).toBe(false);
      expect(mockMutate).not.toHaveBeenCalled();
    });

    it('removes a held chip at once when its file is still waiting to upload', async () => {
      mockIsConfigPending = true;
      let releaseConfig: () => void = () => undefined;
      mockWaitForConfig.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releaseConfig = resolve;
          }),
      );
      const { useFileHandlingNoChatContext, clearUploadRecovery } = await import(
        '../useFileHandling'
      );
      const { result } = renderHook(() =>
        useFileHandlingNoChatContext(undefined, {
          files: new Map(),
          setFiles: jest.fn(),
          setFilesLoading: mockSetFilesLoading,
        }),
      );
      const [held] = result.current.holdFiles([
        { filename: 'report.txt', type: 'text/plain', size: 5 },
      ]);
      const chip = mockAddFile.mock.calls[0][0] as ExtendedFile;
      let upload: Promise<boolean> = Promise.resolve(true);
      act(() => {
        upload = held.attach(new File(['hello'], 'report.txt', { type: 'text/plain' }));
      });

      act(() => clearUploadRecovery(chip.file_id));
      expect(mockDeleteFileById).toHaveBeenCalledWith(chip.file_id, expect.any(Function));

      let accepted = true;
      await act(async () => {
        releaseConfig();
        accepted = await upload;
      });
      expect(accepted).toBe(false);
      expect(mockMutate).not.toHaveBeenCalled();
    });

    it('uploads the selected file when the input is reset before processing starts', async () => {
      const selectedFile = makeSizedFile('notes.txt', 'text/plain', 1024);
      /** Mirrors the live `FileList` an input clears in place when its value is reset */
      const liveFiles = [selectedFile];
      const target = {
        files: liveFiles as unknown as FileList,
        get value() {
          return '';
        },
        set value(_next: string) {
          liveFiles.length = 0;
        },
      };
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        result.current.handleFileChange({
          stopPropagation: jest.fn(),
          target,
        } as unknown as React.ChangeEvent<HTMLInputElement>);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(target.files).toHaveLength(0);
      expect(mockValidateFiles).toHaveBeenCalledWith(
        expect.objectContaining({ fileList: [selectedFile] }),
      );
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('rejects a reattached image that resizing turns into a duplicate', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        const originalFile = makeSizedFile('photo.jpg', 'image/jpeg', 6 * megabyte);
        mockResizeImageIfNeeded.mockImplementation(async () => ({
          file: makeSizedFile('photo.jpg', 'image/jpeg', 4 * megabyte),
          resized: true,
        }));
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await result.current.handleFiles([originalFile]);
          await Promise.resolve();
        });

        expect(mockMutate).toHaveBeenCalledTimes(1);

        await act(async () => {
          await result.current.handleFiles([originalFile]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        /** The duplicate only emerges once resizing has run, so it is the processed batch that
         * has to catch it — and with nothing left to upload the batch still reports the plain
         * duplicate error rather than a per-file skip notice. */
        const [lastPartition] = mockPartitionUploads.mock.calls.at(-1) ?? [];
        expect(lastPartition?.fileList[0].size).toBe(4 * megabyte);
        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_dupe',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not retain reservations when uploads target a custom file setter', async () => {
      mockFileConfig = mergeFileConfig({
        endpoints: { default: { fileSizeLimit: 10, totalSizeLimit: 7 } },
      });
      const customSetter = jest.fn();
      const useFileHandling = await loadHook();
      const { result, rerender } = renderHook(() => useFileHandling({ fileSetter: customSetter }));

      await act(async () => {
        await result.current.handleFiles([makeSizedFile('one.txt', 'text/plain', 4 * megabyte)]);
      });
      /** The custom setter owns the uploads, so a rerender restores the observable chat state */
      rerender();
      await act(async () => {
        await result.current.handleFiles([makeSizedFile('two.txt', 'text/plain', 4 * megabyte)]);
      });

      expect(mockMutate).toHaveBeenCalledTimes(2);
    });

    it('starts the config wait for queued batches without stacking the timeouts', async () => {
      mockIsConfigPending = true;
      let releaseConfig: () => void = () => undefined;
      const configGate = new Promise<void>((resolve) => {
        releaseConfig = resolve;
      });
      mockWaitForConfig.mockImplementation(() => configGate);
      const sharedState = {
        files: new Map(),
        setFiles: jest.fn(),
        setFilesLoading: mockSetFilesLoading,
      };
      const { useFileHandlingNoChatContext } = await import('../useFileHandling');
      const menu = renderHook(() => useFileHandlingNoChatContext(undefined, sharedState));
      const composer = renderHook(() => useFileHandlingNoChatContext(undefined, sharedState));

      let uploads: Promise<boolean[]> = Promise.resolve([]);
      await act(async () => {
        uploads = Promise.all([
          menu.result.current.handleFiles([makeSizedFile('one.txt', 'text/plain', 1024)]),
          composer.result.current.handleFiles([makeSizedFile('two.txt', 'text/plain', 1024)]),
        ]);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockWaitForConfig).toHaveBeenCalledTimes(2);

      await act(async () => {
        releaseConfig();
        await uploads;
      });

      expect(mockMutate).toHaveBeenCalledTimes(2);
    });

    it('shares the total size limit across hook instances writing the same files', async () => {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 10, totalSizeLimit: 7 } },
        });
        const sharedState = {
          files: new Map(),
          setFiles: jest.fn(),
          setFilesLoading: mockSetFilesLoading,
        };
        const { useFileHandlingNoChatContext } = await import('../useFileHandling');
        const menu = renderHook(() => useFileHandlingNoChatContext(undefined, sharedState));
        const composer = renderHook(() => useFileHandlingNoChatContext(undefined, sharedState));

        await act(async () => {
          await Promise.all([
            menu.result.current.handleFiles([makeSizedFile('one.txt', 'text/plain', 4 * megabyte)]),
            composer.result.current.handleFiles([
              makeSizedFile('two.txt', 'text/plain', 4 * megabyte),
            ]),
          ]);
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_total_size_limit', { 0: '7' });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_total_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('shares the total size limit across concurrent upload batches', async () => {
      jest.useFakeTimers();
      try {
        mockFileConfig = mergeFileConfig({
          endpoints: { default: { fileSizeLimit: 10, totalSizeLimit: 7 } },
        });
        const firstFile = makeSizedFile('one.jpg', 'image/jpeg', 4 * megabyte);
        const secondFile = makeSizedFile('two.jpg', 'image/jpeg', 4 * megabyte);
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());

        await act(async () => {
          await Promise.all([
            result.current.handleFiles([firstFile]),
            result.current.handleFiles([secondFile]),
          ]);
          await Promise.resolve();
        });
        await act(async () => {
          jest.advanceTimersByTime(250);
        });

        expect(mockValidateFileSizes).toHaveBeenCalledTimes(2);
        expect(mockValidateFileSizes.mock.calls[1][0].files.size).toBe(1);
        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(mockLocalize).toHaveBeenCalledWith('com_error_files_total_size_limit', { 0: '7' });
        expect(mockShowToast).toHaveBeenCalledWith({
          message: 'com_error_files_total_size_limit',
          status: 'error',
          duration: Infinity,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('localizes the image resize success toast with size details', async () => {
      const originalFile = new File(['original'], 'photo.jpg', { type: 'image/jpeg' });
      const resizedFile = new File(['resized'], 'photo.jpg', { type: 'image/jpeg' });
      mockResizeImageIfNeeded.mockImplementationOnce(async () => ({
        file: resizedFile,
        resized: true,
        result: {
          file: resizedFile,
          originalSize: 2 * 1024 * 1024,
          newSize: 1024 * 1024,
          originalDimensions: { width: 2400, height: 1600 },
          newDimensions: { width: 1200, height: 800 },
          compressionRatio: 0.5,
        },
      }));

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([originalFile]);
      });

      expect(mockLocalize).toHaveBeenCalledWith('com_info_image_resized', {
        0: '2.0',
        1: '1.0',
        2: 50,
      });
      expect(mockShowToast).toHaveBeenCalledWith({
        message: 'com_info_image_resized',
        status: 'success',
        duration: 3000,
      });
    });

    it('uses conversation endpoint when no override is provided', async () => {
      mockConversation = {
        conversationId: 'convo-1',
        endpoint: 'openAI',
        endpointType: 'custom',
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockValidateFiles).toHaveBeenCalledTimes(1);
      const validateCall = mockValidateFiles.mock.calls[0][0];
      const configResult = getEndpointFileConfig({
        endpoint: 'openAI',
        endpointType: 'custom',
        fileConfig: null,
      });
      expect(validateCall.endpointFileConfig).toEqual(configResult);
    });

    it('uses endpointOverride for validation instead of conversation endpoint', async () => {
      mockConversation = {
        conversationId: 'convo-1',
        endpoint: 'openAI',
        endpointType: 'custom',
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() =>
        useFileHandling({ endpointOverride: EModelEndpoint.agents }),
      );

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockValidateFiles).toHaveBeenCalledTimes(1);
      const validateCall = mockValidateFiles.mock.calls[0][0];
      const agentsConfig = getEndpointFileConfig({
        endpoint: EModelEndpoint.agents,
        endpointType: EModelEndpoint.agents,
        fileConfig: null,
      });
      expect(validateCall.endpointFileConfig).toEqual(agentsConfig);
    });

    it('falls back to conversation endpoint when endpointOverride is undefined', async () => {
      mockConversation = {
        conversationId: 'convo-1',
        endpoint: 'anthropic',
        endpointType: undefined,
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling({ endpointOverride: undefined }));

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockValidateFiles).toHaveBeenCalledTimes(1);
      const validateCall = mockValidateFiles.mock.calls[0][0];
      const anthropicConfig = getEndpointFileConfig({
        endpoint: 'anthropic',
        endpointType: undefined,
        fileConfig: null,
      });
      expect(validateCall.endpointFileConfig).toEqual(anthropicConfig);
    });

    it('sends correct endpoint in upload form data when override is set', async () => {
      mockConversation = {
        conversationId: 'convo-1',
        endpoint: 'openAI',
        endpointType: 'custom',
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() =>
        useFileHandling({
          endpointOverride: EModelEndpoint.agents,
          additionalMetadata: { agent_id: 'agent-123' },
        }),
      );

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockMutate).toHaveBeenCalledTimes(1);
      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('endpoint')).toBe(EModelEndpoint.agents);
      expect(formData.get('endpointType')).toBe(EModelEndpoint.agents);
      expect(formData.get('conversationId')).toBeNull();
    });

    it('validates against the agent provider policy, not the agents entry', async () => {
      /* The server validates a saved agent's upload under its provider, so preflighting the
       * `agents` entry rejects provider-supported files that the request would have accepted. */
      mockConversation = { conversationId: 'convo-1', endpoint: 'agents', agent_id: 'agent_a1' };
      mockAgentsMap = { agent_a1: { provider: 'Custom Provider' } };
      mockFileConfig = mergeFileConfig({
        endpoints: {
          agents: { fileSizeLimit: 5 },
          'Custom Provider': { fileSizeLimit: 20 },
        },
      });

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([makeSizedFile('notes.txt', 'text/plain', megabyte)]);
      });

      expect(mockValidateFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          endpointFileConfig: expect.objectContaining({
            fileSizeLimit: mockFileConfig.endpoints['Custom Provider']?.fileSizeLimit,
          }),
        }),
      );
      expect(mockFileConfig.endpoints['Custom Provider']?.fileSizeLimit).not.toEqual(
        mockFileConfig.endpoints.agents?.fileSizeLimit,
      );
    });

    it.each([true, false])(
      'sends server-effective Responses %s rather than guessing from the Azure model',
      async (effective) => {
        mockConversation = { conversationId: 'convo-1', endpoint: 'agents', agent_id: 'agent_a1' };
        mockAgentsMap = {
          agent_a1: {
            provider: EModelEndpoint.azureOpenAI,
            model: 'gpt-6-sol',
            model_parameters: {},
          },
        };
        mockEndpointsConfig = {
          [EModelEndpoint.azureOpenAI]: {
            order: 0,
            responsesApiRouting: {
              'gpt-6-sol': { default: effective, on: effective, off: false },
            },
          },
        };
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());
        await act(async () => {
          await result.current.handleFiles([new File(['hi'], 'a.txt', { type: 'text/plain' })]);
        });
        const formData: FormData = mockMutate.mock.calls[0][0];
        expect(formData.get('useResponsesApi')).toBe(effective ? 'true' : null);
      },
    );

    it.each([false, true])(
      'uploads a snapshot with server policy and provider web search=%s',
      async (webSearch) => {
        mockConversation = { conversationId: 'convo-1', endpoint: 'agents', agent_id: 'agent_a1' };
        mockAgentsMap = {
          agent_a1: {
            provider: EModelEndpoint.azureOpenAI,
            model: 'gpt-6-sol-2026-09-22',
            model_parameters: { web_search: webSearch },
          },
        };
        mockEndpointsConfig = {
          [EModelEndpoint.azureOpenAI]: {
            order: 0,
            responsesApiRouting: {
              'gpt-6-sol-*': {
                default: false,
                on: true,
                off: false,
                withWebSearch: { default: true, on: true, off: true },
              },
            },
          },
        };
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());
        await act(async () => {
          await result.current.handleFiles([new File(['hi'], 'a.txt', { type: 'text/plain' })]);
        });
        const formData: FormData = mockMutate.mock.calls[0][0];
        expect(formData.get('useResponsesApi')).toBe(webSearch ? 'true' : null);
      },
    );

    it('sends the Responses flag a saved agent holds on its own record', async () => {
      /* A saved Azure agent keeps the setting in model_parameters, and without it the
       * server routes a natively supported PDF to extracted text. */
      mockConversation = { conversationId: 'convo-1', endpoint: 'agents', agent_id: 'agent_a1' };
      mockAgentsMap = { agent_a1: { model_parameters: { useResponsesApi: true } } };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([new File(['hi'], 'a.txt', { type: 'text/plain' })]);
      });

      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('useResponsesApi')).toBe('true');
    });

    it('resolves the provider and Responses flag from a fetched agent on a cache miss', async () => {
      /* A direct-link load has no entry for the agent in the map. The record is fetched
       * for the controls, so preflight has to read the same one or the upload is measured
       * against the generic agents limits and loses the Responses flag. */
      mockConversation = { conversationId: 'convo-1', endpoint: 'agents', agent_id: 'agent_a1' };
      mockAgentsMap = {};
      mockAgentQueryData = {
        provider: 'Custom Provider',
        model_parameters: { useResponsesApi: true },
      };
      mockFileConfig = mergeFileConfig({
        endpoints: {
          agents: { fileSizeLimit: 5 },
          'Custom Provider': { fileSizeLimit: 20 },
        },
      });

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([makeSizedFile('notes.txt', 'text/plain', megabyte)]);
      });

      expect(mockValidateFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          endpointFileConfig: expect.objectContaining({
            fileSizeLimit: mockFileConfig.endpoints['Custom Provider']?.fileSizeLimit,
          }),
        }),
      );
      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('useResponsesApi')).toBe('true');
    });

    it('lets a saved agent override the conversation Responses flag', async () => {
      /* Execution runs on the agent's own model parameters, so an upload that trusted
       * the conversation would store a raw provider document the turn then re-resolves
       * to text it has no extraction for. */
      mockConversation = {
        conversationId: 'convo-1',
        endpoint: 'agents',
        agent_id: 'agent_a1',
        useResponsesApi: true,
      };
      mockAgentsMap = { agent_a1: { model_parameters: { useResponsesApi: false } } };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([new File(['hi'], 'a.txt', { type: 'text/plain' })]);
      });

      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('useResponsesApi')).toBeNull();
    });

    it('omits the flag when neither the conversation nor the agent sets it', async () => {
      mockConversation = { conversationId: 'convo-1', endpoint: 'agents', agent_id: 'agent_a1' };
      mockAgentsMap = { agent_a1: { model_parameters: {} } };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([new File(['hi'], 'a.txt', { type: 'text/plain' })]);
      });

      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('useResponsesApi')).toBeNull();
    });

    it('falls back to "default" when no conversation endpoint and no override', async () => {
      mockConversation = {
        conversationId: Constants.NEW_CONVO as string,
        endpoint: null,
        endpointType: undefined,
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockMutate).toHaveBeenCalledTimes(1);
      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('endpoint')).toBe('default');
      expect(formData.get('conversationId')).toBeNull();
    });

    it('sends temporary flag for temporary chat uploads', async () => {
      mockIsTemporary = true;
      mockConversation = {
        conversationId: Constants.NEW_CONVO as string,
        endpoint: 'openAI',
        endpointType: 'custom',
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockMutate).toHaveBeenCalledTimes(1);
      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('conversationId')).toBeNull();
      expect(formData.get('isTemporary')).toBe('true');
    });

    it('does not send temporary flag for agent builder uploads', async () => {
      mockIsTemporary = true;
      mockConversation = {
        conversationId: 'temporary-convo',
        endpoint: 'openAI',
        endpointType: 'custom',
      };

      const useFileHandling = await loadHook();
      const { result } = renderHook(() =>
        useFileHandling({
          endpointOverride: EModelEndpoint.agents,
          additionalMetadata: { agent_id: 'agent-123' },
        }),
      );

      const textFile = new File(['hello'], 'test.txt', { type: 'text/plain' });

      await act(async () => {
        await result.current.handleFiles([textFile]);
      });

      expect(mockMutate).toHaveBeenCalledTimes(1);
      const formData: FormData = mockMutate.mock.calls[0][0];
      expect(formData.get('agent_id')).toBe('agent-123');
      expect(formData.get('conversationId')).toBeNull();
      expect(formData.get('isTemporary')).toBeNull();
    });

    it('awaits HEIC conversion before uploading the converted file', async () => {
      const convertedFile = new File(['jpeg data'], 'photo.jpg', { type: 'image/jpeg' });
      mockProcessFileForUpload.mockImplementationOnce(
        async (_file: File, _quality?: number, onProgress?: (progress: number) => void) => {
          onProgress?.(1);
          return convertedFile;
        },
      );

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      const heicFile = new File(['heic data'], 'photo.bin', { type: 'image/heic' });

      await act(async () => {
        await result.current.handleFiles([heicFile]);
      });

      expect(mockShowToast).toHaveBeenCalledWith({
        message: 'com_info_heic_converting',
        status: 'info',
        duration: 3000,
      });
      expect(mockProcessFileForUpload).toHaveBeenCalledWith(heicFile, 0.9, expect.any(Function));
      expect(mockMutate).toHaveBeenCalledTimes(1);
      const formData: FormData = mockMutate.mock.calls[0][0];
      const uploadedFile = formData.get('file') as File;
      expect(uploadedFile.name).toBe('photo.jpg');
      expect(uploadedFile.type).toBe('image/jpeg');
    });
  });

  describe('explicit File Search activation', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => {
      act(() => jest.runOnlyPendingTimers());
      jest.useRealTimers();
      mockAddFile.mockReset();
      mockReplaceFile.mockReset();
      mockDeleteFileById.mockReset();
    });

    const document = () => new File(['hello'], 'search.txt', { type: 'text/plain' });
    const succeed = (body: FormData) => {
      mockUploadOptions.onSuccess?.(
        {
          temp_file_id: body.get('file_id') as string,
          file_id: 'persisted-search-file',
          filepath: '/files/search.txt',
          type: 'text/plain',
          filename: 'search.txt',
          source: 'local',
          embedded: true,
        },
        body,
      );
    };

    it.each([false, true])(
      'cancels a visible staged document through a separate tray instance (preenabled: %s)',
      async (preenabled) => {
        mockEphemeralAgent = { file_search: preenabled };
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        mockResizeImageIfNeeded.mockImplementationOnce(async (file: File) => {
          await gate;
          return { file, resized: false };
        });
        const { useFileHandlingNoChatContext, clearUploadRecovery, hasInFlightUpload } =
          await import('../useFileHandling');
        const { result } = renderHook(() => {
          const [files, setFiles] = React.useState(new Map<string, ExtendedFile>());
          mockAddFile.mockImplementation((file) =>
            setFiles((previous) => new Map(previous).set(file.file_id, file)),
          );
          mockReplaceFile.mockImplementation((file) =>
            setFiles((previous) => new Map(previous).set(file.file_id, file)),
          );
          mockDeleteFileById.mockImplementation((id) =>
            setFiles((previous) => {
              const next = new Map(previous);
              next.delete(id);
              return next;
            }),
          );
          const state = { files, setFiles, conversation: null };
          return {
            owner: useFileHandlingNoChatContext(undefined, state),
            tray: useFileHandlingNoChatContext(undefined, state),
            files,
          };
        });
        let pending: Promise<boolean> = Promise.resolve(false);
        act(() => {
          pending = result.current.owner.handleFiles(
            [document(), new File(['image'], 'surviving.png', { type: 'image/png' })],
            EToolResources.file_search,
          );
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        const canceledId = mockAddFile.mock.calls[0][0].file_id;
        expect(result.current.files.has(canceledId)).toBe(true);
        expect(hasInFlightUpload(canceledId)).toBe(true);
        act(() => result.current.tray.abortUpload(canceledId));
        expect(hasInFlightUpload(canceledId)).toBe(false);
        expect(result.current.files.has(canceledId)).toBe(false);
        act(() => clearUploadRecovery(canceledId, { retainFileSearch: true }));
        await act(async () => {
          release();
          await pending;
          jest.runAllTicks();
        });
        expect(result.current.files.has(canceledId)).toBe(false);
        expect(mockMutate.mock.calls.some(([body]) => body.get('file_id') === canceledId)).toBe(
          false,
        );
        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(mockEphemeralAgent.file_search).toBe(preenabled);
        act(() => succeed(mockMutate.mock.calls[0][0]));
        expect(mockEphemeralAgent.file_search).toBe(true);
      },
    );

    it('ignores late canceled responses without deleting a replacement or disabling Code', async () => {
      mockEphemeralAgent = { execute_code: true };
      const {
        default: useFileHandling,
        clearUploadRecovery,
        hasInFlightUpload,
      } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.execute_code, {
          fileId: 'reused-upload',
        });
      });
      const oldBody = mockMutate.mock.calls[0][0] as FormData;
      const oldOptions = mockUploadOptions;
      act(() => clearUploadRecovery('reused-upload'));
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search, {
          fileId: 'reused-upload',
        });
      });
      const deletes = mockDeleteFileById.mock.calls.length;
      act(() => {
        oldOptions.onError?.({ code: 'ERR_CANCELED' }, oldBody);
        oldOptions.onSuccess?.(
          {
            temp_file_id: 'reused-upload',
            file_id: 'old-server-file',
            filepath: '',
            type: 'text/plain',
            filename: 'old.txt',
            source: 'local',
            embedded: true,
          },
          oldBody,
        );
      });
      expect(hasInFlightUpload('reused-upload')).toBe(true);
      expect(mockDeleteFileById).toHaveBeenCalledTimes(deletes);
      expect(mockEphemeralAgent.execute_code).toBe(true);
      expect(mockEphemeralAgent.file_search).not.toBe(true);
      act(() => succeed(mockMutate.mock.calls[1][0]));
      expect(mockEphemeralAgent.file_search).toBe(true);
      expect(hasInFlightUpload('reused-upload')).toBe(false);
    });

    it('releases an assigned ID rejected before staging', async () => {
      const { default: useFileHandling, hasInFlightUpload } = await import('../useFileHandling');
      mockValidateFiles.mockReturnValueOnce(false);
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        expect(
          await result.current.handleFiles([document()], EToolResources.file_search, {
            fileId: 'rejected-upload',
          }),
        ).toBe(false);
      });
      expect(hasInFlightUpload('rejected-upload')).toBe(false);
      expect(mockMutate).not.toHaveBeenCalled();
    });

    it('does not consume a replacement assigned ID when its canceled queued predecessor finishes', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockIsConfigPending = true;
      mockWaitForConfig.mockImplementation(() => gate);
      const { default: useFileHandling, hasInFlightUpload } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandling());
      let first: Promise<boolean> = Promise.resolve(false);
      let second: Promise<boolean> = Promise.resolve(false);
      act(() => {
        first = result.current.handleFiles([document()], EToolResources.file_search, {
          fileId: 'queued-replacement',
        });
        second = result.current.handleFiles([document()], EToolResources.file_search, {
          fileId: 'queued-replacement',
        });
      });
      await act(async () => {
        release();
        expect(await first).toBe(false);
        expect(await second).toBe(true);
      });
      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(hasInFlightUpload('queued-replacement')).toBe(true);
      act(() => succeed(mockMutate.mock.calls[0][0]));
      expect(mockEphemeralAgent.file_search).toBe(true);
    });

    it.each(['config', 'resize', 'queue'])(
      'preserves a disable made after initiation but before %s finishes',
      async (boundary) => {
        const conversationId = Constants.NEW_CONVO as string;
        setFileSearchChoice(conversationId, true);
        mockEphemeralAgent = { file_search: true };
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        if (boundary !== 'resize') {
          mockIsConfigPending = true;
          mockWaitForConfig.mockImplementation(() => gate);
        } else {
          mockImageDecodes = false;
          mockResizeImageIfNeeded.mockImplementationOnce(async (file: File) => {
            await gate;
            return { file, resized: false };
          });
        }
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());
        let first: Promise<boolean> | undefined;
        let pending: Promise<boolean> = Promise.resolve(false);
        act(() => {
          if (boundary === 'queue') {
            first = result.current.handleFiles([
              new File(['one'], 'first.txt', { type: 'text/plain' }),
            ]);
          }
          pending = result.current.handleFiles(
            boundary === 'resize'
              ? [document(), new File(['image'], 'companion.png', { type: 'image/png' })]
              : [document()],
            EToolResources.file_search,
          );
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(mockMutate).not.toHaveBeenCalled();
        setFileSearchChoice(conversationId, false);
        mockEphemeralAgent = { file_search: false };
        await act(async () => {
          release();
          await first;
          await pending;
          jest.runAllTicks();
        });
        const body = mockMutate.mock.calls.find(
          ([form]) => form.get('tool_resource') === EToolResources.file_search,
        )?.[0] as FormData;
        expect(body).toBeDefined();
        act(() => succeed(body));
        expect(mockEphemeralAgent.file_search).toBe(false);
        if (boundary === 'resize') expect(mockDeleteFileById).toHaveBeenCalled();
      },
    );

    it.each(['context', 'no-context'])(
      'captures ordering before the SharePoint download await (%s)',
      async (variant) => {
        const conversationId = Constants.NEW_CONVO as string;
        setFileSearchChoice(conversationId, true);
        mockEphemeralAgent = { file_search: true };
        mockDownloadedFiles = [document()];
        let release: () => void = () => undefined;
        mockDownloadGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sharePoint = await import('../useSharePointFileHandling');
        const props = { toolResource: EToolResources.file_search };
        const state = { files: new Map(), setFiles: jest.fn(), conversation: null };
        const useSharePoint =
          variant === 'context'
            ? () => sharePoint.default(props)
            : () => sharePoint.useSharePointFileHandlingNoChatContext(props, state);
        const { result } = renderHook(() => useSharePoint());
        let pending: Promise<void> = Promise.resolve();
        act(() => {
          pending = result.current.handleSharePointFiles([picked()]);
        });
        expect(mockMutate).not.toHaveBeenCalled();
        setFileSearchChoice(conversationId, false);
        mockEphemeralAgent = { file_search: false };
        await act(async () => {
          release();
          await pending;
        });
        expect(mockMutate).toHaveBeenCalledTimes(1);
        act(() => succeed(mockMutate.mock.calls[0][0]));
        expect(mockEphemeralAgent.file_search).toBe(false);
      },
    );

    it('activates after persistence and before the attachment is submit-ready', async () => {
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      const onSuccess = jest.fn(() => expect(mockEphemeralAgent.file_search).toBe(true));
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search, { onSuccess });
      });
      expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
      act(() => succeed(mockMutate.mock.calls[0][0]));
      expect(mockEphemeralAgent.file_search).toBe(true);
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(mockUpdateFileById).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ progress: 1 }),
        expect.anything(),
      );
    });

    it.each(['empty', 'rejected', 'invalid', 'oversized'])(
      'does not activate for an %s batch',
      async (mode) => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        if (mode === 'rejected') mockValidateFiles.mockReturnValueOnce(false);
        if (mode === 'invalid') {
          mockValidateFiles.mockImplementationOnce(() => {
            throw new Error('invalid config');
          });
        }
        mockFileConfig = mergeFileConfig({ endpoints: { default: { fileSizeLimit: 1 } } });
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());
        const files =
          mode === 'empty'
            ? []
            : [
                mode === 'oversized'
                  ? makeSizedFile('large.txt', 'text/plain', 2 * megabyte)
                  : document(),
              ];
        await act(async () => {
          expect(await result.current.handleFiles(files, EToolResources.file_search)).toBe(false);
        });
        expect(mockMutate).not.toHaveBeenCalled();
        expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
        error.mockRestore();
      },
    );

    it.each([false, true])('preserves preenabled=%s on cancel/error', async (enabled) => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      mockEphemeralAgent = { file_search: enabled };
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search);
      });
      const body = mockMutate.mock.calls[0][0] as FormData;
      act(() => result.current.abortUpload(body.get('file_id') as string));
      act(() => succeed(body));
      expect(mockEphemeralAgent.file_search).toBe(enabled);
      expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
      act(() => mockUploadOptions.onError?.(new Error('upload failed'), body));
      expect(mockEphemeralAgent.file_search).toBe(enabled);
      log.mockRestore();
    });

    it('does not activate on upload failure without cancellation', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search);
      });
      act(() => {
        mockUploadOptions.onError?.(new Error('upload failed'), mockMutate.mock.calls[0][0]);
      });
      expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
      log.mockRestore();
    });

    it('activates when a surviving file in a partially rejected batch succeeds', async () => {
      mockFileConfig = mergeFileConfig({ endpoints: { default: { fileSizeLimit: 1 } } });
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        expect(
          await result.current.handleFiles(
            [document(), makeSizedFile('large.txt', 'text/plain', 2 * megabyte)],
            EToolResources.file_search,
          ),
        ).toBe(true);
      });
      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
      act(() => succeed(mockMutate.mock.calls[0][0]));
      expect(mockEphemeralAgent.file_search).toBe(true);
    });

    it('retains only activation when New Chat keeps the upload as a draft', async () => {
      const { clearUploadRecovery } = await import('../useFileHandling');
      const onSuccess = jest.fn();
      const onAbort = jest.fn();
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search, {
          onSuccess,
          onAbort,
        });
      });
      const body = mockMutate.mock.calls[0][0] as FormData;
      act(() => clearUploadRecovery(body.get('file_id') as string, { retainFileSearch: true }));
      expect(onAbort).toHaveBeenCalledTimes(1);
      act(() => succeed(body));
      expect(mockEphemeralAgent.file_search).toBe(true);
      expect(onSuccess).not.toHaveBeenCalled();
    });

    it('activates only the originating conversation after navigation', async () => {
      mockConversation = { conversationId: 'origin', endpoint: 'openAI' };
      const useFileHandling = await loadHook();
      const { result, rerender } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search);
      });
      mockConversation = { conversationId: 'destination', endpoint: 'openAI' };
      rerender();
      act(() => succeed(mockMutate.mock.calls[0][0]));
      expect(mockSetEphemeralAgent).toHaveBeenCalledWith(expect.any(Function), 'origin');
      expect(mockSetEphemeralAgent).not.toHaveBeenCalledWith(expect.anything(), 'destination');
    });

    it.each([undefined, EToolResources.context])(
      'leaves implicit/context uploads unchanged (%s)',
      async (resource) => {
        const useFileHandling = await loadHook();
        const { result } = renderHook(() => useFileHandling());
        await act(async () => {
          await result.current.handleFiles([document()], resource);
        });
        act(() => succeed(mockMutate.mock.calls[0][0]));
        expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
      },
    );

    it('does not change saved-agent tool configuration', async () => {
      mockConversation = { agent_id: 'agent_saved', endpoint: 'agents' };
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([document()], EToolResources.file_search);
      });
      act(() => succeed(mockMutate.mock.calls[0][0]));
      expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
    });

    it.each(['empty', 'rejected', 'success', 'download failure'])(
      'uses the same persistence boundary for SharePoint (%s)',
      async (mode) => {
        const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        mockDownloadedFiles = mode === 'empty' ? [] : [document()];
        if (mode === 'rejected') mockValidateFiles.mockReturnValueOnce(false);
        if (mode === 'download failure') mockDownloadError = new Error('download failed');
        const { useSharePointFileHandlingNoChatContext } = await import(
          '../useSharePointFileHandling'
        );
        const { result } = renderHook(() =>
          useSharePointFileHandlingNoChatContext(
            { toolResource: EToolResources.file_search },
            { files: new Map(), setFiles: jest.fn(), conversation: null },
          ),
        );
        await act(async () => {
          await result.current.handleSharePointFiles([picked()]);
        });
        expect(mockSetEphemeralAgent).not.toHaveBeenCalled();
        if (mode === 'success') {
          expect(mockMutate).toHaveBeenCalledTimes(1);
          act(() => succeed(mockMutate.mock.calls[0][0]));
          expect(mockEphemeralAgent.file_search).toBe(true);
        } else {
          expect(mockMutate).not.toHaveBeenCalled();
        }
        log.mockRestore();
      },
    );
  });

  /** Callers gate success messaging on this result, so a rejected upload must not report true */
  describe('acceptance result', () => {
    it('resolves false when validation rejects the files', async () => {
      mockValidateFiles.mockImplementationOnce(() => false);

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleFiles([
          new File(['hello'], 'dupe.txt', { type: 'text/plain' }),
        ]);
      });

      expect(accepted).toBe(false);
      expect(mockMutate).not.toHaveBeenCalled();
    });

    it('resolves false when validation throws', async () => {
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      mockValidateFiles.mockImplementationOnce(() => {
        throw new Error('invalid file config');
      });

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleFiles([
          new File(['hello'], 'test.txt', { type: 'text/plain' }),
        ]);
      });

      expect(accepted).toBe(false);
      consoleError.mockRestore();
    });

    it('resolves true when the files are accepted', async () => {
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleFiles([
          new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        ]);
      });

      expect(accepted).toBe(true);
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('uses a preassigned file id and marks it in flight before the config wait', async () => {
      mockIsConfigPending = true;
      let releaseConfig!: () => void;
      mockWaitForConfig.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseConfig = resolve;
          }),
      );
      const assignedFileId = 'preassigned-file';
      const { default: useFileHandling, hasInFlightUpload } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandling());

      let acceptedPromise!: Promise<boolean>;
      act(() => {
        acceptedPromise = result.current.handleFiles(
          [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
          undefined,
          { fileId: assignedFileId },
        );
      });

      expect(hasInFlightUpload(assignedFileId)).toBe(true);

      await act(async () => {
        releaseConfig();
        await acceptedPromise;
      });

      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      expect(uploadBody.get('file_id')).toBe(assignedFileId);
    });

    it('clears a preassigned file id when validation rejects the files', async () => {
      mockValidateFiles.mockImplementationOnce(() => false);
      const assignedFileId = 'rejected-preassigned-file';
      const { default: useFileHandling, hasInFlightUpload } = await import('../useFileHandling');
      const { result } = renderHook(() => useFileHandling());

      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleFiles(
          [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
          undefined,
          { fileId: assignedFileId },
        );
      });

      expect(accepted).toBe(false);
      expect(hasInFlightUpload(assignedFileId)).toBe(false);
      expect(mockMutate).not.toHaveBeenCalled();
    });

    it('dismisses the upload warning and reports the temporary id on success', async () => {
      const dismissWarning = jest.fn();
      mockStartUploadWarning.mockReturnValueOnce(dismissWarning);
      const onStart = jest.fn();
      const onSuccess = jest.fn();
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles(
          [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
          undefined,
          { onStart, onSuccess },
        );
      });

      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      const fileId = uploadBody.get('file_id') as string;
      expect(onStart).toHaveBeenCalledWith(fileId);

      act(() => {
        mockUploadOptions.onSuccess?.(
          {
            temp_file_id: fileId,
            file_id: 'saved-file-id',
            filepath: '/files/notes.txt',
            type: 'text/plain',
            filename: 'notes.txt',
            source: 'local',
            embedded: false,
          },
          uploadBody,
        );
      });

      expect(onSuccess).toHaveBeenCalledWith(fileId);
      expect(dismissWarning).toHaveBeenCalledTimes(1);
    });

    it('keeps the upload delivery path on the completed attachment', async () => {
      jest.useFakeTimers();
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([
          new File(['hello'], 'notes.docx', {
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          }),
        ]);
      });

      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      act(() => {
        mockUploadOptions.onSuccess?.(
          {
            temp_file_id: uploadBody.get('file_id') as string,
            file_id: 'saved-file-id',
            filepath: '/files/notes.docx',
            type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            filename: 'notes.docx',
            source: 'local',
            embedded: false,
            llmDeliveryPath: 'text',
          },
          uploadBody,
        );
        jest.runAllTimers();
      });
      jest.useRealTimers();

      const [, completion] = mockUpdateFileById.mock.calls.at(-1) as [
        string,
        { llmDeliveryPath?: string },
      ];
      expect(completion.llmDeliveryPath).toBe('text');
    });

    it('resolves false when every file fails preprocessing', async () => {
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      mockProcessFileForUpload.mockRejectedValue(new Error('HEIC conversion failed'));

      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleFiles([
          new File(['first'], 'first.heic', { type: 'image/heic' }),
          new File(['second'], 'second.heic', { type: 'image/heic' }),
        ]);
      });

      expect(accepted).toBe(false);
      expect(mockProcessFileForUpload).toHaveBeenCalledTimes(2);
      expect(mockMutate).not.toHaveBeenCalled();
      consoleLog.mockRestore();
    });

    it('dismisses only the failed upload warning and runs its recovery', async () => {
      const dismissFirst = jest.fn();
      const dismissSecond = jest.fn();
      mockStartUploadWarning.mockReturnValueOnce(dismissFirst).mockReturnValueOnce(dismissSecond);
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const firstRecovery = jest.fn();
      const secondRecovery = jest.fn();
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles(
          [new File(['first'], 'pasted-text.txt', { type: 'text/plain' })],
          undefined,
          { onError: firstRecovery },
        );
        await result.current.handleFiles(
          [new File(['second'], 'pasted-text-2.txt', { type: 'text/plain' })],
          undefined,
          { onError: secondRecovery },
        );
      });

      expect(mockMutate).toHaveBeenCalledTimes(2);
      const firstUploadBody = mockMutate.mock.calls[0][0] as FormData;

      act(() => mockUploadOptions.onError?.(new Error('first upload failed'), firstUploadBody));

      expect(firstRecovery).toHaveBeenCalledTimes(1);
      expect(secondRecovery).not.toHaveBeenCalled();

      act(() => mockUploadOptions.onError?.(new Error('first upload failed'), firstUploadBody));
      expect(firstRecovery).toHaveBeenCalledTimes(1);
      expect(dismissFirst).toHaveBeenCalledTimes(1);
      expect(dismissSecond).not.toHaveBeenCalled();
      consoleLog.mockRestore();
    });

    it('dismisses the warning when a separate file form removes the pending attachment', async () => {
      const dismissWarning = jest.fn();
      mockStartUploadWarning.mockReturnValueOnce(dismissWarning);
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const recovery = jest.fn();
      const { default: useFileHandling, useFileHandlingNoChatContext } = await import(
        '../useFileHandling'
      );
      const { result: uploadResult } = renderHook(() => useFileHandling());

      await act(async () => {
        await uploadResult.current.handleFiles(
          [new File(['pasted text'], 'pasted-text.txt', { type: 'text/plain' })],
          undefined,
          { onError: recovery },
        );
      });

      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      const uploadOptions = mockUploadOptions;
      const fileId = uploadBody.get('file_id') as string;
      const { result: removalResult } = renderHook(() =>
        useFileHandlingNoChatContext(undefined, {
          files: new Map(),
          setFiles: jest.fn(),
        }),
      );

      act(() => {
        removalResult.current.abortUpload(fileId);
      });
      expect(dismissWarning).toHaveBeenCalledTimes(1);
      act(() => uploadOptions.onError?.(new Error('upload failed after removal'), uploadBody));

      expect(recovery).not.toHaveBeenCalled();
      consoleLog.mockRestore();
    });
  });
  it('finishes a persisted replacement after its success callback consumes the source', async () => {
    jest.useFakeTimers();
    try {
      let eligible = true;
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles(
          [new File(['text'], 'replacement.txt', { type: 'text/plain' })],
          undefined,
          {
            shouldCommit: () => eligible,
            onSuccess: () => {
              eligible = false;
            },
          },
        );
      });
      const body = mockMutate.mock.calls[0][0] as FormData;
      act(() => {
        mockUploadOptions.onSuccess?.(
          {
            temp_file_id: body.get('file_id') as string,
            file_id: 'saved',
            filepath: '/files/saved',
            type: 'text/plain',
            filename: 'replacement.txt',
            source: 'local',
            embedded: false,
          },
          body,
        );
        jest.runAllTimers();
      });
      expect(eligible).toBe(false);
      expect(mockUpdateFileById).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ progress: 1 }),
        false,
        expect.any(Function),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('rechecks upload ownership when queued file-map updaters execute', () => {
    const useUpdateFiles = jest.requireActual('../useUpdateFiles').default;
    const updates: React.SetStateAction<Map<string, ExtendedFile>>[] = [];
    const setFiles = (update: React.SetStateAction<Map<string, ExtendedFile>>) =>
      updates.push(update);
    const { result } = renderHook(() => useUpdateFiles(setFiles));
    let ownsComposer = true;
    const isCurrent = () => ownsComposer;
    const file = { file_id: 'existing', progress: 0.2, size: 1 } as ExtendedFile;
    act(() => {
      result.current.addFile(file, isCurrent);
      result.current.replaceFile(file, isCurrent);
      result.current.updateFileById(file.file_id, { progress: 1 }, false, isCurrent);
      result.current.deleteFileById(file.file_id, isCurrent);
    });
    ownsComposer = false;
    const destination = new Map([[file.file_id, file]]);
    for (const update of updates) {
      expect(typeof update === 'function' ? update(destination) : update).toBe(destination);
    }
  });

  it('rechecks the upload entry identity when deferred disposal executes', () => {
    const useUpdateFiles =
      jest.requireActual<typeof import('../useUpdateFiles')>('../useUpdateFiles').default;
    const updates: React.SetStateAction<Map<string, ExtendedFile>>[] = [];
    const { result } = renderHook(() => useUpdateFiles((update) => updates.push(update)));
    const original = new File(['old'], 'old.txt', { type: 'text/plain' });
    const replacement = new File(['fresh'], 'fresh.txt', { type: 'text/plain' });
    const file = { file_id: 'retired-id', file: original, progress: 0.2, size: 3 };
    act(() =>
      result.current.deleteFileById('retired-id', (files) => {
        const entry = files.get('retired-id');
        return entry?.file === original && entry.progress < 1;
      }),
    );
    const update = updates[0];
    expect(typeof update).toBe('function');
    if (typeof update !== 'function') throw new Error('Expected a deferred update');
    const retained = { file_id: 'kept', progress: 1, size: 1 };
    const retired = new Map<string, ExtendedFile>([
      ['retired-id', file],
      ['kept', retained],
    ]);
    expect(update(retired).has('retired-id')).toBe(false);
    expect(update(retired).get('kept')).toBe(retained);
    for (const entry of [
      { ...file, file: replacement },
      { ...file, progress: 1 },
    ]) {
      const current = new Map<string, ExtendedFile>([
        ['retired-id', entry],
        ['kept', retained],
      ]);
      expect(update(current)).toBe(current);
    }
    const current = new Map([['kept', retained]]);
    expect(update(current)).toBe(current);
  });

  describe('stalled attachments', () => {
    /**
     * The upload only starts once the browser has decoded the image, so a decode
     * it refuses must not leave the attachment parked below `progress: 1` — the
     * composer reads that as "still uploading" and disables send for the rest of
     * the session.
     */
    it('drops an image the browser cannot decode instead of parking it mid-upload', async () => {
      mockImageDecodes = false;
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([
          new File(['broken'], 'photo.png', { type: 'image/png' }),
        ]);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const addedFile = mockAddFile.mock.calls[0][0] as { file_id: string };
      expect(mockMutate).not.toHaveBeenCalled();
      expect(mockDeleteFileById).toHaveBeenCalledWith(addedFile.file_id, expect.any(Function));
      await waitFor(() =>
        expect(mockShowToast).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'photo.png: com_error_files_invalid_image',
            status: 'error',
          }),
        ),
      );
    });

    it('reports the failure through the upload lifecycle when a decode fails', async () => {
      mockImageDecodes = false;
      const onError = jest.fn();
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles(
          [new File(['broken'], 'photo.png', { type: 'image/png' })],
          undefined,
          { fileId: 'pending-paste-id', onError },
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(onError).toHaveBeenCalledWith('pending-paste-id');
    });

    /**
     * Every client-side handle for an upload is keyed by the id the request was
     * sent with; `temp_file_id` is only the server's echo of it. Reconciling
     * against the echo strands the attachment when the two disagree.
     */
    it('keys the completed attachment temporary id to the id the request was sent with', async () => {
      jest.useFakeTimers();
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([
          new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        ]);
      });

      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      const fileId = uploadBody.get('file_id') as string;

      act(() => {
        mockUploadOptions.onSuccess?.(
          {
            temp_file_id: 'an-id-the-client-never-sent',
            file_id: 'saved-file-id',
            filepath: '/files/notes.txt',
            type: 'text/plain',
            filename: 'notes.txt',
            source: 'local',
            embedded: false,
          },
          uploadBody,
        );
      });
      act(() => {
        jest.runAllTimers();
      });
      jest.useRealTimers();

      /** Removal deletes by the value's own ids, so a temporary id that is not the
       * map key leaves a chip the user cannot clear. */
      const [, completion] = mockUpdateFileById.mock.calls.at(-1) as [string, { progress: number }];
      expect(completion).toMatchObject({ progress: 1, temp_file_id: fileId });
      consoleLog.mockRestore();
    });

    it('releases the upload reservation when a decode fails', async () => {
      /** A stable setter so both batches share one upload scope, and a file map that
       * never observes the file — the render that would release the reservation
       * cannot happen once the failed decode has removed it. */
      const sharedState = {
        files: new Map(),
        setFiles: jest.fn(),
        setFilesLoading: mockSetFilesLoading,
      };
      const { useFileHandlingNoChatContext } = await import('../useFileHandling');
      const { result, rerender } = renderHook(() =>
        useFileHandlingNoChatContext(undefined, sharedState),
      );
      const pick = () => new File(['broken'], 'photo.png', { type: 'image/png' });

      mockImageDecodes = false;
      await act(async () => {
        await result.current.handleFiles([pick()]);
      });
      await act(async () => {
        await Promise.resolve();
      });

      rerender();
      mockPartitionUploads.mockClear();
      mockImageDecodes = true;
      await act(async () => {
        await result.current.handleFiles([pick()]);
      });

      /** A reservation the failed decode left behind is merged into the next batch's
       * validation, so re-picking the same file reads as a duplicate and its size
       * keeps counting against the composer's limits. */
      const [{ files: validatedAgainst }] = mockPartitionUploads.mock.calls[0];
      expect(validatedAgainst.size).toBe(0);
      expect(mockMutate).toHaveBeenCalledTimes(1);
    });

    it('completes the attachment against the id the request was sent with', async () => {
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());

      await act(async () => {
        await result.current.handleFiles([
          new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        ]);
      });

      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      const fileId = uploadBody.get('file_id') as string;

      act(() => {
        mockUploadOptions.onSuccess?.(
          {
            temp_file_id: 'an-id-the-client-never-sent',
            file_id: 'saved-file-id',
            filepath: '/files/notes.txt',
            type: 'text/plain',
            filename: 'notes.txt',
            source: 'local',
            embedded: false,
          },
          uploadBody,
        );
      });

      const updatedIds = mockUpdateFileById.mock.calls.map(([id]) => id);
      expect(updatedIds).toContain(fileId);
      expect(updatedIds).not.toContain('an-id-the-client-never-sent');
      consoleLog.mockRestore();
    });

    it('skips browser image decoding for explicit execute_code SVG uploads', async () => {
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      const svg = new File(['<svg><rect/></svg>'], 'logo.svg', { type: 'image/svg+xml' });

      /** Even an SVG that fails Image decoding (e.g. missing xmlns) must still upload
       * to the code interpreter without width/height so it routes through /api/files. */
      mockImageDecodes = false;
      await act(async () => {
        await result.current.handleFiles([svg], 'execute_code');
      });

      expect(mockMutate).toHaveBeenCalledTimes(1);
      const uploadBody = mockMutate.mock.calls[0][0] as FormData;
      expect(uploadBody.get('tool_resource')).toBe('execute_code');
      expect(uploadBody.get('width')).toBeNull();
      expect(uploadBody.get('height')).toBeNull();
    });

    it('sends execute_code on ephemeral unified uploads only when Run Code is enabled', async () => {
      const useFileHandling = await loadHook();
      const sheet = new File(['a,b\n1,2'], 'sales.csv', { type: 'text/csv' });

      mockConversation = { conversationId: 'convo-1', endpoint: EModelEndpoint.openAI };
      mockEphemeralAgent = { execute_code: true };
      const { result, rerender } = renderHook(() => useFileHandling());
      await act(async () => {
        await result.current.handleFiles([sheet]);
      });
      expect((mockMutate.mock.calls[0][0] as FormData).get('execute_code')).toBe('true');

      mockMutate.mockClear();
      mockEphemeralAgent = { execute_code: false };
      rerender();
      await act(async () => {
        await result.current.handleFiles([sheet]);
      });
      expect((mockMutate.mock.calls[0][0] as FormData).get('execute_code')).toBeNull();

      mockMutate.mockClear();
      mockEphemeralAgent = { execute_code: true };
      mockConversation = {
        conversationId: 'convo-2',
        endpoint: EModelEndpoint.agents,
        agent_id: 'agent_saved',
      };
      rerender();
      await act(async () => {
        await result.current.handleFiles([sheet]);
      });
      expect((mockMutate.mock.calls[0][0] as FormData).get('execute_code')).toBeNull();
    });

    it('surfaces upload extraction warnings via warning toast and stays silent when absent', async () => {
      const useFileHandling = await loadHook();
      const { result } = renderHook(() => useFileHandling());
      const warningKey = 'com_ui_files_extraction_empty';
      mockLocalize.mockImplementation((key: string, values?: Record<string, string>) =>
        key === warningKey ? `No text in "${values?.[0]}"` : key,
      );

      try {
        await act(async () => {
          await result.current.handleFiles([
            new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' }),
            new File(['%PDF-1.4'], 'good.pdf', { type: 'application/pdf' }),
          ]);
        });

        const scanBody = mockMutate.mock.calls[0][0] as FormData;
        const goodBody = mockMutate.mock.calls[1][0] as FormData;

        act(() => {
          mockUploadOptions.onSuccess?.(
            {
              temp_file_id: goodBody.get('file_id') as string,
              file_id: 'saved-good-id',
              filepath: '/files/good.pdf',
              type: 'application/pdf',
              filename: 'good.pdf',
              source: 'local',
              embedded: false,
              llmDeliveryPath: 'none',
            },
            goodBody,
          );
        });

        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(mockShowToast).not.toHaveBeenCalled();

        act(() => {
          mockUploadOptions.onSuccess?.(
            {
              temp_file_id: scanBody.get('file_id') as string,
              file_id: 'saved-scan-id',
              filepath: '/files/scan.pdf',
              type: 'application/pdf',
              filename: 'scan.pdf',
              source: 'local',
              embedded: false,
              llmDeliveryPath: 'none',
              warning: warningKey,
            },
            scanBody,
          );
        });

        await waitFor(() =>
          expect(mockShowToast).toHaveBeenCalledWith({
            message: 'No text in "scan.pdf"',
            status: 'warning',
            duration: Infinity,
          }),
        );
      } finally {
        mockLocalize.mockImplementation((key: string) => key);
      }
    });
  });
});
