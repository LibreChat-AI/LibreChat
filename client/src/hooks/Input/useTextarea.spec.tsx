import { getDefaultStore } from 'jotai';
import { act, renderHook, waitFor } from '@testing-library/react';
import { Constants, EToolResources } from 'librechat-data-provider';
import { pendingComposerTextByConvoId } from '@librechat/chat/react';
import type { UploadLifecycleCallbacks } from '~/hooks/Files/useFileHandling';
import type { PasteAsFileContext } from '~/utils/files';
import {
  getDraft,
  getFilesDraft,
  getNewConversationDraftId,
  getPendingDraftId,
  renewNewConversationDraftToken,
} from '~/utils/drafts';

const mockForceResize = jest.fn();
const mockInsertTextAtCursor = jest.fn();
const mockResolvePastedTextFile = jest.fn();
const mockRouteFiles = jest.fn();
const mockGetUploadOptions = jest.fn(() => [EToolResources.context]);
const mockSetFilesLoading = jest.fn();
const mockShowToast = jest.fn();
const mockOpenModal = jest.fn();
const mockLocalize = jest.fn((key: string) => key);
const mockSetActivePrompt = jest.fn();
const mockSetValue = jest.fn();
let mockActivePrompt: string | undefined;

let useTextarea: typeof import('./useTextarea').default;
let mockIndex = 0;
let mockIsSubmitting = false;
let mockIsUploadConfigPending = false;
let mockIsUnifiedMode = false;
let mockAgentsMap: Record<string, { name: string }> | undefined = {};
const mockReady = { pending: false, missing: false, denied: false };
let mockTarget = mockReady;
let mockConversation: { endpoint: string; conversationId?: string; agent_id?: string } = {
  endpoint: 'openAI',
  conversationId: 'convo-1',
};

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils/drafts'),
  ...jest.requireActual('~/utils/files'),
  forceResize: mockForceResize,
  insertTextAtCursor: mockInsertTextAtCursor,
  resolvePastedTextFile: mockResolvePastedTextFile,
  getEntityName: jest.fn(({ name }: { name?: string }) => name || 'com_ui_agent'),
  getEntity: jest.fn(
    ({
      endpoint,
      agent_id = '',
      agentsMap,
    }: {
      endpoint: string;
      agent_id?: string;
      agentsMap?: Record<string, { name: string }>;
    }) => ({ entity: agentsMap?.[agent_id], isAgent: endpoint === 'agents', isAssistant: false }),
  ),
  checkIfScrollable: jest.fn(() => false),
}));

jest.mock('recoil', () => ({
  useRecoilValue: jest.fn(() => true),
  useRecoilState: jest.fn(() => [mockActivePrompt, mockSetActivePrompt]),
}));

jest.mock('@librechat/client', () => ({
  useToastContext: jest.fn(() => ({ showToast: mockShowToast })),
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    enterToSend: { key: 'enterToSend' },
    pasteLongTextAsFile: { key: 'pasteLongTextAsFile' },
    activePromptByIndex: jest.fn(() => ({ key: 'activePrompt' })),
  },
}));

jest.mock('~/hooks/Messages/useLatestMessage', () => ({
  useLatestMessageMeta: jest.fn(() => undefined),
}));

jest.mock('~/hooks/Input/useComposerBindings', () => ({
  __esModule: true,
  default: jest.fn(() => ({ submitOverride: undefined, yieldedChords: undefined })),
}));

jest.mock('~/hooks/Files/useFileUploadRouter', () => ({
  __esModule: true,
  default: jest.fn(() => mockRouteFiles),
}));

jest.mock('~/Providers/AgentsMapContext', () => ({
  useAgentsMapContext: jest.fn(() => mockAgentsMap),
}));

jest.mock('~/Providers/TargetContext', () => ({
  useTargetContext: jest.fn(() => mockTarget),
}));

jest.mock('~/hooks/Conversations/useGetSender', () => ({
  __esModule: true,
  default: jest.fn(() => jest.fn(() => 'Assistant')),
}));

jest.mock('~/hooks/Files/useUploadOptions', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    getOptions: mockGetUploadOptions,
    uploadsDisabled: false,
    isConfigPending: mockIsUploadConfigPending,
    isConfigResolved: !mockIsUploadConfigPending,
    isUnifiedMode: mockIsUnifiedMode,
  })),
}));

jest.mock('~/data-provider', () => ({
  useInteractionHealthCheck: jest.fn(() => jest.fn(async () => true)),
}));

jest.mock('~/Providers/ChatContext', () => ({
  useChatContext: jest.fn(() => ({
    index: mockIndex,
    conversation: mockConversation,
    isSubmitting: mockIsSubmitting,
    files: new Map(),
    setFilesLoading: mockSetFilesLoading,
  })),
}));

jest.mock('~/Providers', () => ({
  useChatFormContext: jest.fn(() => ({ setValue: mockSetValue })),
  useUploadModalContext: jest.fn(() => ({ openModal: mockOpenModal })),
}));

jest.mock('@librechat/chat', () => ({
  ...jest.requireActual('@librechat/chat'),
  resolveComposerKeyDown: jest.fn(),
}));

jest.mock('~/common', () => ({ globalAudioId: 'global-audio' }));

jest.mock('~/hooks', () => ({
  useLocalize: jest.fn(() => mockLocalize),
}));

const pastedText = 'a'.repeat(2501);

beforeAll(async () => {
  useTextarea = (await import('./useTextarea')).default;
});

const createPasteEvent = (files: File[] = []) => ({
  clipboardData: {
    files,
    getData: jest.fn(() => pastedText),
  },
  preventDefault: jest.fn(),
});

const renderTextareaHook = (initialAnswerModeActive = false, initialText = '') => {
  const textArea = document.createElement('textarea');
  textArea.value = initialText;
  const submitButton = document.createElement('button');
  const setIsScrollable = jest.fn();
  let answerModeActive = initialAnswerModeActive;
  const hook = renderHook(() =>
    useTextarea({
      textAreaRef: { current: textArea },
      submitButtonRef: { current: submitButton },
      setIsScrollable,
      answerModeActive,
      enterToSend: true,
    }),
  );
  const rerender = (nextAnswerModeActive = answerModeActive) => {
    answerModeActive = nextAnswerModeActive;
    hook.rerender();
  };

  return { ...hook, rerender, textArea };
};

describe('useTextarea long-paste fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockActivePrompt = undefined;
    getDefaultStore().set(pendingComposerTextByConvoId('convo-1'), undefined);
    mockIndex = 0;
    mockIsSubmitting = false;
    mockIsUploadConfigPending = false;
    mockIsUnifiedMode = false;
    mockConversation = { endpoint: 'openAI', conversationId: 'convo-1' };
    mockGetUploadOptions.mockReturnValue([EToolResources.context]);
    mockSetValue.mockReset();
    mockResolvePastedTextFile.mockImplementation((text: string) => ({
      file: new File([text], 'pasted-text.txt', { type: 'text/plain' }),
      toolResource: EToolResources.context,
    }));
  });

  it('inserts a preset prompt when the textarea refuses focus', () => {
    mockActivePrompt = 'selected prompt';
    const textArea = document.createElement('textarea');
    textArea.value = 'draft text';
    textArea.setSelectionRange(6, 10);
    const focus = jest.spyOn(textArea, 'focus').mockImplementation();
    mockSetValue.mockImplementation((_name: string, value: string) => {
      textArea.value = value;
    });

    renderHook(() =>
      useTextarea({
        textAreaRef: { current: textArea },
        submitButtonRef: { current: null },
        setIsScrollable: jest.fn(),
        enterToSend: true,
      }),
    );

    expect(mockSetValue).toHaveBeenCalledWith('text', 'draft selected prompt', {
      shouldDirty: true,
      shouldValidate: true,
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(textArea);
    expect(textArea.selectionStart).toBe(21);
    expect(textArea.selectionEnd).toBe(21);
    expect(mockSetActivePrompt).toHaveBeenCalledWith(undefined);
  });

  it('dispatches an input event when handing text to the composer', () => {
    getDefaultStore().set(pendingComposerTextByConvoId('convo-1'), 'continued text');
    const textArea = document.createElement('textarea');
    const inputListener = jest.fn();
    textArea.addEventListener('input', inputListener);
    mockSetValue.mockImplementation((_name: string, value: string) => {
      textArea.value = value;
    });

    renderHook(() =>
      useTextarea({
        textAreaRef: { current: textArea },
        submitButtonRef: { current: null },
        setIsScrollable: jest.fn(),
        enterToSend: true,
      }),
    );

    expect(mockSetValue).toHaveBeenCalledWith('text', 'continued text', {
      shouldDirty: true,
      shouldValidate: true,
    });
    expect(inputListener).toHaveBeenCalledTimes(1);
    expect(getDefaultStore().get(pendingComposerTextByConvoId('convo-1'))).toBeUndefined();
  });

  it('keeps long pasted text inline while the composer is the answer box', () => {
    const { result } = renderTextareaHook(true);
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(mockResolvePastedTextFile).not.toHaveBeenCalled();
    expect(mockRouteFiles).not.toHaveBeenCalled();
  });

  it('restores the paste when attachment validation rejects the file', async () => {
    mockRouteFiles.mockResolvedValueOnce(false);
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'before selected after';
    textArea.setSelectionRange(7, 15);
    mockInsertTextAtCursor.mockImplementationOnce((element: HTMLTextAreaElement, text: string) => {
      element.setRangeText(text, element.selectionStart, element.selectionEnd, 'end');
    });
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockInsertTextAtCursor).toHaveBeenCalledTimes(1));
    expect(mockInsertTextAtCursor).toHaveBeenCalledWith(textArea, pastedText);
    expect(textArea.value).toBe(`before ${pastedText} after`);
    expect(mockForceResize).toHaveBeenCalledWith(textArea);
  });

  it('does not restore the paste when the attachment is accepted', async () => {
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result, textArea } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockRouteFiles).toHaveBeenCalled());
    expect(mockRouteFiles.mock.calls[0][2]).toEqual(expect.objectContaining({ pastedText }));
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(textArea.value).toBe('');
  });

  it('does not restore a canceled paste when its queued upload later resolves false', async () => {
    let rejectUpload!: (accepted: boolean) => void;
    mockRouteFiles.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          rejectUpload = resolve;
        }),
    );
    const { result } = renderTextareaHook();
    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );
    const lifecycle = mockRouteFiles.mock.calls[0][2] as UploadLifecycleCallbacks;
    act(() => lifecycle.onAbort?.(lifecycle.fileId!));
    await act(async () => rejectUpload(false));
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
  });

  it('does not restore a superseded source after its editor takes recovery', async () => {
    let finish!: (accepted: boolean) => void;
    mockRouteFiles.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderTextareaHook();
    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );
    const lifecycle = mockRouteFiles.mock.calls[0][2] as UploadLifecycleCallbacks;
    act(() => lifecycle.onRecoveryTransferred?.());
    act(() => lifecycle.onError?.(lifecycle.fileId!));
    await act(async () => finish(false));
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
  });

  it('replaces selected draft text when the attachment is accepted', async () => {
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result, textArea } = renderTextareaHook();
    const inputListener = jest.fn();
    textArea.value = 'before selected after';
    textArea.setSelectionRange(7, 15);
    textArea.addEventListener('input', inputListener);
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(textArea.value).toBe('before  after');
    expect(textArea.selectionStart).toBe(7);
    expect(textArea.selectionEnd).toBe(7);
    expect(inputListener).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockRouteFiles).toHaveBeenCalledTimes(1));
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
  });

  it('restores the paste after an upload failure when the composer is unchanged', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('file-1');
        return Promise.resolve(true);
      },
    );
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'before selected after';
    textArea.setSelectionRange(7, 15);
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    expect(textArea.value).toBe('before  after');
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();

    act(() => uploadLifecycle?.onError?.('file-1'));

    expect(mockInsertTextAtCursor).toHaveBeenCalledWith(textArea, pastedText);
    expect(mockForceResize).toHaveBeenCalledWith(textArea);
    expect(getFilesDraft('convo-1')).toEqual(
      expect.objectContaining({ fileIds: [], pendingPastes: {} }),
    );
  });

  it('skips upload-failure recovery when the conversation changed', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('file-1');
        return Promise.resolve(true);
      },
    );
    const { result, rerender } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    mockConversation = { endpoint: 'openAI', conversationId: 'convo-2' };
    rerender();

    act(() => uploadLifecycle?.onError?.('file-1'));

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).not.toHaveBeenCalled();
    expect(getFilesDraft('convo-1').pendingPastes['file-1']?.text).toBe(pastedText);
  });

  it('skips upload-failure recovery when answer mode becomes active', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return Promise.resolve(true);
      },
    );
    const { result, rerender } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    rerender(true);

    act(() => uploadLifecycle?.onError?.('file-1'));

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).not.toHaveBeenCalled();
  });

  it('skips upload-failure recovery when the composer content changed', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('file-1');
        return Promise.resolve(true);
      },
    );
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'draft at paste time';
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    textArea.value = 'draft after more typing';

    act(() => uploadLifecycle?.onError?.('file-1'));

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).not.toHaveBeenCalled();
    expect(getFilesDraft('convo-1').pendingPastes['file-1']?.text).toBe(pastedText);
  });

  it('reinserts a failed paste at its anchor when another tab owns the draft', async () => {
    /** The ownership guard skips the only durable copy of the paste, so this callback is all that
     * is left holding it: refusing because the composer moved on would lose the text outright. */
    localStorage.setItem('librechat-live-tab:other-tab', JSON.stringify({ seenAt: Date.now() }));
    localStorage.setItem(
      'filesDraft_convo-1',
      JSON.stringify({ fileIds: ['other-tab-file'], pendingPastes: {}, tabId: 'other-tab' }),
    );
    let insertOffset = -1;
    mockInsertTextAtCursor.mockImplementationOnce((element: HTMLTextAreaElement) => {
      insertOffset = element.selectionStart;
    });
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return Promise.resolve(true);
      },
    );
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'draft at paste time';
    textArea.setSelectionRange('draft at paste time'.length, 'draft at paste time'.length);
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    expect(getFilesDraft('convo-1').pendingPastes).toEqual({});
    textArea.value = 'draft at paste time and more';

    act(() => uploadLifecycle?.onError?.('file-1'));

    expect(mockInsertTextAtCursor).toHaveBeenCalledWith(textArea, pastedText);
    expect(insertOffset).toBe('draft at paste time'.length);
  });

  it('does not restore a failed paste into a second unsaved draft', async () => {
    mockConversation = { endpoint: 'openAI', conversationId: Constants.NEW_CONVO as string };
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('first-draft-file');
        return Promise.resolve(true);
      },
    );
    const { result, rerender } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    renewNewConversationDraftToken();
    mockConversation = { endpoint: 'openAI', conversationId: Constants.NEW_CONVO as string };
    rerender();

    act(() => uploadLifecycle?.onError?.('first-draft-file'));

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).not.toHaveBeenCalled();
  });

  it('still restores a failed paste when another pane starts a new conversation', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('first-draft-file');
        return Promise.resolve(true);
      },
    );
    const { result, textArea } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    renewNewConversationDraftToken(1);

    act(() => uploadLifecycle?.onError?.('first-draft-file'));

    expect(mockInsertTextAtCursor).toHaveBeenCalledWith(textArea, pastedText);
    expect(mockForceResize).toHaveBeenCalledWith(textArea);
    expect(getFilesDraft('convo-1')).toEqual(
      expect.objectContaining({ fileIds: [], pendingPastes: {} }),
    );
  });

  it('stores a pending paste under the submitting pane draft key', async () => {
    mockIndex = 1;
    mockIsSubmitting = true;
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('pane-1-file');
        return Promise.resolve(true);
      },
    );
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() =>
      expect(getFilesDraft(getPendingDraftId(1)).pendingPastes['pane-1-file']?.text).toBe(
        pastedText,
      ),
    );
    expect(getFilesDraft(Constants.PENDING_CONVO)).toEqual(
      expect.objectContaining({ fileIds: [], pendingPastes: {} }),
    );
    expect(uploadLifecycle).toBeDefined();
  });

  it('stores a pending paste under the idle unsaved pane draft key', async () => {
    mockIndex = 1;
    mockConversation = { endpoint: 'openAI', conversationId: Constants.NEW_CONVO as string };
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('pane-1-new-file');
        return Promise.resolve(true);
      },
    );
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() =>
      expect(
        getFilesDraft(getNewConversationDraftId(1)).pendingPastes['pane-1-new-file']?.text,
      ).toBe(pastedText),
    );
    expect(getFilesDraft(Constants.NEW_CONVO)).toEqual(
      expect.objectContaining({ fileIds: [], pendingPastes: {} }),
    );
    expect(uploadLifecycle).toBeDefined();
  });

  it('persists paste recovery before the upload route resolves', async () => {
    let finish!: (accepted: boolean) => void;
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    expect(uploadLifecycle?.fileId).toEqual(expect.any(String));
    expect(getFilesDraft('convo-1').pendingPastes[uploadLifecycle?.fileId ?? '']?.text).toBe(
      pastedText,
    );

    await act(async () => {
      finish(true);
    });
  });

  it('does not restore a delayed rejection after the conversation changes', async () => {
    let finish!: (accepted: boolean) => void;
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const { result, rerender } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    const fileId = uploadLifecycle?.fileId ?? '';
    expect(getFilesDraft('convo-1').pendingPastes[fileId]?.text).toBe(pastedText);
    mockConversation = { endpoint: 'openAI', conversationId: 'convo-2' };
    rerender();

    await act(async () => {
      finish(false);
    });

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).not.toHaveBeenCalled();
    expect(getFilesDraft('convo-1').pendingPastes[fileId]?.text).toBe(pastedText);
  });

  it('does not restore a delayed rejection after the composer changes', async () => {
    let finish!: (accepted: boolean) => void;
    mockRouteFiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'draft at paste time';
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    textArea.value = 'draft after more typing';

    await act(async () => {
      finish(false);
    });

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).not.toHaveBeenCalled();
  });

  it('persists the replaced selection so reload recovery can drop stale draft text', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('replaced-file');
        return Promise.resolve(true);
      },
    );
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'before selected after';
    textArea.setSelectionRange(7, 15);
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() =>
      expect(getFilesDraft('convo-1').pendingPastes['replaced-file']).toEqual({
        text: pastedText,
        selectionStart: 7,
        selectionEnd: 15,
        replacedText: 'selected',
        sequence: 1,
        replacedApplied: true,
        anchorBefore: 'before ',
        anchorAfter: ' after',
      }),
    );
    expect(getDraft('convo-1')).toBe('before  after');
    expect(textArea.value).toBe('before  after');
    expect(uploadLifecycle).toBeDefined();
  });

  it('persists a one-character composer snapshot while the paste upload is pending', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('one-char-file');
        return Promise.resolve(true);
      },
    );
    const { result, textArea } = renderTextareaHook();
    textArea.value = 'x';
    textArea.setSelectionRange(1, 1);
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle).toBeDefined());
    expect(textArea.value).toBe('x');
    expect(getDraft('convo-1')).toBe('x');
  });

  it('still starts the paste upload when draft persistence throws', async () => {
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    expect(() =>
      act(() =>
        result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
      ),
    ).not.toThrow();

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockRouteFiles).toHaveBeenCalledTimes(1));
    setItem.mockRestore();
  });

  it('removes durable pasted text after a successful upload', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        lifecycle?.onStart?.('successful-file');
        return Promise.resolve(true);
      },
    );
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() =>
      expect(getFilesDraft('convo-1').pendingPastes['successful-file']?.text).toBe(pastedText),
    );
    act(() => uploadLifecycle?.onSuccess?.('successful-file'));

    expect(getFilesDraft('convo-1')).toEqual(
      expect.objectContaining({
        fileIds: ['successful-file'],
        pendingPastes: {},
      }),
    );
  });

  it('does not treat a successful upload as failed when draft storage reads throw', async () => {
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return Promise.resolve(true);
      },
    );
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(uploadLifecycle?.fileId).toEqual(expect.any(String)));
    const getItem = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(() =>
      act(() => {
        uploadLifecycle?.onSuccess?.(uploadLifecycle?.fileId ?? 'missing-file');
      }),
    ).not.toThrow();
    getItem.mockRestore();
  });

  it('restores the paste when attachment routing rejects unexpectedly', async () => {
    const error = new Error('upload failed');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRouteFiles.mockRejectedValueOnce(error);
    const { result, textArea } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(mockInsertTextAtCursor).toHaveBeenCalledTimes(1));
    expect(mockInsertTextAtCursor).toHaveBeenCalledWith(textArea, pastedText);
    expect(mockForceResize).toHaveBeenCalledWith(textArea);
    expect(consoleError).toHaveBeenCalledWith('clipboard file routing error', error);
    consoleError.mockRestore();
  });

  it('clears the loading state when clipboard file routing rejects unexpectedly', async () => {
    const error = new Error('upload failed');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockRouteFiles.mockRejectedValueOnce(error);
    const { result } = renderTextareaHook();
    const event = createPasteEvent([new File(['file'], 'notes.txt', { type: 'text/plain' })]);

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(mockSetFilesLoading).toHaveBeenLastCalledWith(false));
    expect(consoleError).toHaveBeenCalledWith('clipboard file routing error', error);
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('routes a paste to context while the file config is still pending', async () => {
    mockIsUploadConfigPending = true;
    mockGetUploadOptions.mockReturnValue([]);
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result } = renderTextareaHook();

    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );

    await waitFor(() => expect(mockRouteFiles).toHaveBeenCalledTimes(1));
    expect(mockRouteFiles.mock.calls[0][1]).toBe(EToolResources.context);
    expect(mockGetUploadOptions).not.toHaveBeenCalled();
    expect(mockShowToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_error_files_unsupported' }),
    );
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('still rejects a paste once the loaded config offers nothing', async () => {
    mockGetUploadOptions.mockReturnValue([]);
    const { result } = renderTextareaHook();

    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith({
        message: 'com_error_files_unsupported',
        status: 'error',
      }),
    );
    expect(mockRouteFiles).not.toHaveBeenCalled();
  });

  it('numbers a second paste made while the first is still queued', async () => {
    mockResolvePastedTextFile.mockImplementation((text: string, ctx: PasteAsFileContext) => {
      const name = ctx.attachedFilenames.has('pasted-text.txt')
        ? 'pasted-text-2.txt'
        : 'pasted-text.txt';
      return {
        file: new File([text], name, { type: 'text/plain' }),
        toolResource: EToolResources.context,
      };
    });
    let finishFirst!: (accepted: boolean) => void;
    mockRouteFiles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    );
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result } = renderTextareaHook();

    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );
    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );

    expect(mockRouteFiles.mock.calls[0][0][0].name).toBe('pasted-text.txt');
    expect(mockRouteFiles.mock.calls[1][0][0].name).toBe('pasted-text-2.txt');

    await act(async () => {
      finishFirst(true);
    });

    mockRouteFiles.mockResolvedValueOnce(true);
    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );

    expect(mockRouteFiles.mock.calls[2][0][0].name).toBe('pasted-text.txt');
  });

  it('abandons a queued paste upload once the composer moved to another conversation', async () => {
    let finish!: (accepted: boolean) => void;
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const { result, rerender } = renderTextareaHook();

    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );

    expect(uploadLifecycle?.shouldCommit?.()).toBe(true);

    mockConversation = { endpoint: 'openAI', conversationId: 'convo-2' };
    rerender();

    expect(uploadLifecycle?.shouldCommit?.()).toBe(false);

    await act(async () => {
      finish(false);
    });

    expect(getFilesDraft('convo-1').pendingPastes[uploadLifecycle?.fileId ?? '']?.text).toBe(
      pastedText,
    );
  });

  it('abandons a queued paste upload once the pane started another unsaved chat', async () => {
    mockConversation = { endpoint: 'openAI', conversationId: Constants.NEW_CONVO as string };
    let finish!: (accepted: boolean) => void;
    let uploadLifecycle: UploadLifecycleCallbacks | undefined;
    mockRouteFiles.mockImplementationOnce(
      (_files: File[], _toolResource: EToolResources, lifecycle?: UploadLifecycleCallbacks) => {
        uploadLifecycle = lifecycle;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const { result } = renderTextareaHook();

    act(() =>
      result.current.handlePaste(
        createPasteEvent() as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
      ),
    );

    expect(uploadLifecycle?.shouldCommit?.()).toBe(true);

    renewNewConversationDraftToken(0);

    expect(uploadLifecycle?.shouldCommit?.()).toBe(false);

    await act(async () => {
      finish(false);
    });
  });
});

describe('useTextarea composer handoff', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSetValue.mockReset();
    mockActivePrompt = undefined;
    getDefaultStore().set(pendingComposerTextByConvoId('convo-1'), undefined);
    mockConversation = { endpoint: 'openAI', conversationId: 'convo-1' };
  });

  /** A surface the reader is leaving (a continued subagent thread) hands its
   *  words to the destination conversation. It travels in memory, so it is
   *  delivered whatever the Save Drafts preference is. */
  it('drains text handed to this conversation into the composer exactly once', () => {
    getDefaultStore().set(pendingComposerTextByConvoId('convo-1'), 'Take this further.');
    mockSetValue.mockImplementation((_name: string, value: string) => {
      expect(value).toBe('Take this further.');
    });
    const { textArea } = renderTextareaHook();

    expect(mockSetValue).toHaveBeenCalledWith('text', 'Take this further.', {
      shouldDirty: true,
      shouldValidate: true,
    });
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(mockForceResize).toHaveBeenCalledWith(textArea);
    expect(getDefaultStore().get(pendingComposerTextByConvoId('convo-1'))).toBeUndefined();
    expect(getDraft('convo-1')).toBe('');
  });

  /** A conversation moved here from beside the chat brings its unsent words by hand, and the
   *  draft saved for it can have put the same words in the composer already. */
  it('adds nothing when the composer already holds the words handed to it', () => {
    getDefaultStore().set(pendingComposerTextByConvoId('convo-1'), 'Take this further.');
    renderTextareaHook(false, 'Take this further.');

    expect(mockSetValue).not.toHaveBeenCalled();
    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(getDefaultStore().get(pendingComposerTextByConvoId('convo-1'))).toBeUndefined();
  });

  it('leaves the composer alone when nothing was handed to this conversation', () => {
    renderTextareaHook();

    expect(mockInsertTextAtCursor).not.toHaveBeenCalled();
    expect(getDefaultStore().get(pendingComposerTextByConvoId('convo-1'))).toBeUndefined();
  });
});

describe('useTextarea clipboard routing in unified mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockIndex = 0;
    mockIsSubmitting = false;
    mockIsUploadConfigPending = false;
    mockIsUnifiedMode = true;
    mockConversation = { endpoint: 'openAI', conversationId: 'convo-1' };
    mockGetUploadOptions.mockReturnValue([EToolResources.context, EToolResources.execute_code]);
  });

  it('routes a pasted file without offering the destination chooser', async () => {
    /* The attach button no longer shows the chooser in unified mode, so raising it here
     * would deliver the same file differently depending on how it was added. */
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result } = renderTextareaHook();
    const pastedFile = new File(['%PDF-'], 'report.pdf', { type: 'application/pdf' });
    const event = createPasteEvent([pastedFile]);

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(mockRouteFiles).toHaveBeenCalledTimes(1));
    expect(mockRouteFiles.mock.calls[0][1]).toBeUndefined();
    expect(mockOpenModal).not.toHaveBeenCalled();
  });

  it('holds a paste rather than offering the chooser before the config lands', async () => {
    /* Neither answer is safe while pending: the chooser sends an explicit destination a
     * unified deployment no longer uses, and skipping it sends none, which a legacy one
     * refuses. */
    mockIsUnifiedMode = false;
    mockIsUploadConfigPending = true;
    const { result } = renderTextareaHook();
    const pastedFile = new File(['%PDF-'], 'report.pdf', { type: 'application/pdf' });
    const event = createPasteEvent([pastedFile]);

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(mockShowToast).toHaveBeenCalled());
    expect(mockOpenModal).not.toHaveBeenCalled();
    expect(mockRouteFiles).not.toHaveBeenCalled();
  });

  it('still honors a destination the caller already resolved', async () => {
    /* The long-text paste knows the file belongs in the text context, and unified routing
     * does not override a caller that already decided. */
    mockRouteFiles.mockResolvedValueOnce(true);
    const { result } = renderTextareaHook();
    const event = createPasteEvent();

    act(() =>
      result.current.handlePaste(event as unknown as React.ClipboardEvent<HTMLTextAreaElement>),
    );

    await waitFor(() => expect(mockRouteFiles).toHaveBeenCalledTimes(1));
    expect(mockRouteFiles.mock.calls[0][1]).toBe(EToolResources.context);
    expect(mockOpenModal).not.toHaveBeenCalled();
  });
});

describe('useTextarea placeholder updates', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockConversation = { endpoint: 'openAI', conversationId: 'convo-1' };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('updates the placeholder from the answer hint while the field holds restored multi-row text without moving the caret or clearing selection', () => {
    const textArea = document.createElement('textarea');
    const submitButton = document.createElement('button');
    let currentPlaceholder: string | undefined = 'Something else';

    const { rerender } = renderHook(() =>
      useTextarea({
        textAreaRef: { current: textArea },
        submitButtonRef: { current: submitButton },
        setIsScrollable: jest.fn(),
        placeholder: currentPlaceholder,
        enterToSend: true,
      }),
    );

    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(textArea.getAttribute('placeholder')).toBe('Something else');

    // Answer mode ends and code restores multi-row draft text with a live selection.
    textArea.value = 'line 1\nline 2\nline 3';
    textArea.setSelectionRange(7, 13, 'forward');
    currentPlaceholder = undefined;
    rerender();

    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(textArea.getAttribute('placeholder')).toBe('com_endpoint_message_new');
    expect(textArea.value).toBe('line 1\nline 2\nline 3');
    expect(textArea.selectionStart).toBe(7);
    expect(textArea.selectionEnd).toBe(13);
    expect(textArea.selectionDirection).toBe('forward');

    // Once the user deletes the restored text, the empty field shows the chat hint.
    textArea.value = '';
    expect(textArea.getAttribute('placeholder')).toBe('com_endpoint_message_new');
  });

  describe('in a chat with an agent', () => {
    const SELECT = 'com_endpoint_agent_placeholder';
    const SELECT_ANOTHER = 'com_endpoint_agent_gone_placeholder';
    const loading = { target: { ...mockReady, pending: true } };
    type State = { map?: Record<string, { name: string }>; target: typeof mockReady };

    /** What the empty box says in one state after another. */
    const show = (states: State[], agentId?: string) => {
      const texts: Array<string | null> = [];
      const enter = ({ map, target }: State) => {
        mockAgentsMap = map;
        mockTarget = target;
      };
      mockConversation = { endpoint: 'agents', conversationId: 'convo-1', agent_id: agentId };
      const textArea = document.createElement('textarea');
      const submitButton = document.createElement('button');
      enter(states[0]);
      const { rerender } = renderHook(() =>
        useTextarea({
          textAreaRef: { current: textArea },
          submitButtonRef: { current: submitButton },
          setIsScrollable: jest.fn(),
          enterToSend: true,
        }),
      );
      for (const state of states) {
        enter(state);
        rerender();
        act(() => {
          jest.advanceTimersByTime(100);
        });
        texts.push(textArea.getAttribute('placeholder'));
      }
      return texts;
    };

    beforeEach(() => {
      mockLocalize.mockImplementation((key: string, options?: Record<string, string>) =>
        options ? `${key}:${options[0]}` : key,
      );
    });

    afterEach(() => {
      mockLocalize.mockImplementation((key: string) => key);
      mockAgentsMap = {};
      mockTarget = mockReady;
    });

    it('says nothing until the selected agent has loaded', () => {
      const map = { agent_1: { name: 'Accounts' } };
      expect(show([loading, { map, target: mockReady }], 'agent_1')).toEqual([
        '',
        'com_endpoint_message_new:Accounts',
      ]);
    });

    it('asks for an agent only once loading is over and none is selected', () => {
      expect(show([loading, { map: {}, target: mockReady }])).toEqual(['', SELECT]);
      expect(show([loading, { target: mockReady }])).toEqual(['', SELECT]);
    });

    it.each(['missing', 'denied'] as const)('asks for another agent when it is %s', (reason) => {
      const gone = { map: {}, target: { ...mockReady, [reason]: true } };
      expect(show([loading, gone], 'agent_1')).toEqual(['', SELECT_ANOTHER]);
    });

    it.each(['missing', 'denied'] as const)(
      'ignores a stale list while the agent is %s',
      (reason) => {
        const map = { agent_1: { name: 'Accounts' } };
        const ready = { map, target: mockReady };
        const gone = { map, target: { ...mockReady, [reason]: true } };
        expect(show([ready, gone, ready], 'agent_1')).toEqual([
          'com_endpoint_message_new:Accounts',
          SELECT_ANOTHER,
          'com_endpoint_message_new:Accounts',
        ]);
      },
    );

    it('falls back to the usual text when the selected agent fails to load', () => {
      expect(show([loading, { target: mockReady }], 'agent_1')).toEqual([
        '',
        'com_endpoint_message_new:com_ui_agent',
      ]);
    });
  });
});
