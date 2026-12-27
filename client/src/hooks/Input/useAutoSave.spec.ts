const mockSetDraftEphemeralAgent = jest.fn();
const mockSaveDrafts = { current: true };

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: jest.fn(),
  useSetRecoilState: () => mockSetDraftEphemeralAgent,
}));

jest.mock('~/store', () => ({ ephemeralAgentByConvoId: (id: string) => id }));

jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({ saveDrafts: mockSaveDrafts.current }),
}));

jest.mock('~/Providers', () => ({
  useChatFormContext: jest.fn(),
}));

jest.mock('~/data-provider', () => ({
  useGetFiles: jest.fn(),
}));

jest.mock('~/hooks/Files/useFileHandling', () => ({
  hasInFlightUpload: jest.fn(() => false),
}));

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  getDraft: jest.fn(),
  setDraft: jest.fn(),
  clearDraft: jest.fn(),
  clearAllDrafts: jest.fn(),
}));

import React from 'react';
import { render, renderHook, act } from '@testing-library/react';
import { useRecoilValue } from 'recoil';
import { Constants, LocalStorageKeys, request } from 'librechat-data-provider';
import { useChatFormContext } from '~/Providers';
import { useGetFiles } from '~/data-provider';
import { hasInFlightUpload } from '~/hooks/Files/useFileHandling';
import { beginFileSearchUpload, captureFileSearchUpload } from '~/hooks/Files/search';
import {
  encodeBase64,
  clearDraft,
  clearAllDrafts,
  getAskAnswerDraftId,
  getDraft,
  getFilesDraft,
  getPendingDraftId,
  setDraft,
  setFilesDraft,
  renewNewConversationDraftToken,
} from '~/utils';
import {
  bindComposerLaunch,
  adoptComposerConversation,
  registerComposerDraft,
  captureComposerDraft,
} from '~/utils/drafts';
import { markPastedTextFile } from '~/utils/files';
import { useAutoSave } from '~/hooks';
import type { CapturedComposerDraft } from '~/utils/drafts';
import type { ExtendedFile } from '~/common';

const mockSetValue = jest.fn();
const mockGetDraft = getDraft as jest.Mock;
const mockSetDraft = setDraft as jest.Mock;

const makeTextAreaRef = (value = '') =>
  ({
    current: { value, addEventListener: jest.fn(), removeEventListener: jest.fn() },
  }) as unknown as React.RefObject<HTMLTextAreaElement>;

/** The registry `isTabLive` reads. A stamped tab keeps its claim only while it keeps reporting,
 * so a scenario about another tab has to say whether that tab is still open. */
const markTabLive = (tabId: string): void =>
  localStorage.setItem(`librechat-live-tab:${tabId}`, JSON.stringify({ seenAt: Date.now() }));

const markTabGone = (tabId: string): void => localStorage.removeItem(`librechat-live-tab:${tabId}`);

beforeEach(() => {
  localStorage.clear();
  (useRecoilValue as jest.Mock).mockReturnValue(undefined);
  (useChatFormContext as jest.Mock).mockReturnValue({ setValue: mockSetValue });
  (useGetFiles as jest.Mock).mockReturnValue({ data: [] });
  (hasInFlightUpload as jest.Mock).mockReturnValue(false);
  mockGetDraft.mockReturnValue('');
});

describe('useAutoSave — conversation switching', () => {
  it('recovers blocked pending drafts when this document sweeps an expired foreign lease', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    try {
      markTabLive('expired-owner');
      const textAreaRef = makeTextAreaRef('');
      (useGetFiles as jest.Mock).mockReturnValue({ data: [{ file_id: 'lease-file', bytes: 3 }] });
      const { result, rerender, unmount } = renderHook(
        ({ isSubmitting }: { isSubmitting: boolean }) => {
          const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
          useAutoSave({
            conversationId: 'lease-destination',
            isSubmitting,
            textAreaRef,
            files,
            setFiles,
          });
          return files;
        },
        { initialProps: { isSubmitting: true } },
      );
      setFilesDraft(Constants.PENDING_CONVO, { fileIds: ['lease-file'], pendingPastes: {} });
      setFilesDraft('lease-destination', {
        fileIds: ['foreign-file'],
        pendingPastes: {},
        tabId: 'expired-owner',
      });
      act(() => rerender({ isSubmitting: false }));
      expect(getFilesDraft('lease-destination').tabId).toBe('expired-owner');
      await act(async () => {
        jest.advanceTimersByTime(160_000);
        await Promise.resolve();
      });
      expect(localStorage.getItem('librechat-live-tab:expired-owner')).toBeNull();
      expect(getFilesDraft(Constants.PENDING_CONVO).fileIds).toEqual([]);
      expect(getFilesDraft('lease-destination').fileIds).toEqual(['lease-file']);
      expect(result.current.has('lease-file')).toBe(true);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a live paste when a same-conversation rerun enters and leaves the pending phase', () => {
    const textAreaRef = makeTextAreaRef();
    const paste: ExtendedFile = {
      file_id: 'unsent-rerun-paste',
      progress: 0.2,
      size: 100,
      type: 'text/plain',
      pastedText: 'unrelated exact clipboard text',
    };
    const hook = renderHook(
      ({ isSubmitting }) => {
        const [files, setFiles] = React.useState(new Map<string, ExtendedFile>());
        useAutoSave({
          conversationId: 'rerun-conversation',
          isSubmitting,
          textAreaRef,
          files,
          setFiles,
        });
        return { files, setFiles };
      },
      { initialProps: { isSubmitting: false } },
    );
    act(() => hook.result.current.setFiles(new Map([[paste.file_id, paste]])));
    setFilesDraft('rerun-conversation', {
      fileIds: [paste.file_id],
      pendingPastes: { [paste.file_id]: { text: paste.pastedText!, selectionStart: 0 } },
    });
    textAreaRef.current!.value = 'Keep this draft';
    mockSetValue.mockClear();
    act(() => hook.rerender({ isSubmitting: true }));
    expect(hook.result.current.files.get(paste.file_id)).toBe(paste);
    expect(getFilesDraft(getPendingDraftId()).pendingPastes[paste.file_id]?.text).toBe(
      paste.pastedText,
    );
    expect(mockSetValue).not.toHaveBeenCalledWith('text', '');
    act(() => hook.rerender({ isSubmitting: false }));
    expect(hook.result.current.files.get(paste.file_id)).toBe(paste);
    expect(textAreaRef.current!.value).toBe('Keep this draft');
    expect(getFilesDraft('rerun-conversation').pendingPastes[paste.file_id]?.text).toBe(
      paste.pastedText,
    );
    hook.unmount();
  });

  it('clears the textarea when switching to a conversation with no draft', () => {
    const { rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({
          conversationId,
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1' } },
    );

    act(() => {
      rerender({ conversationId: 'convo-2' });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', '');
  });

  it('restores the saved draft when switching to a conversation with one', () => {
    mockGetDraft.mockImplementation((id: string) => (id === 'convo-2' ? 'Hello, world!' : ''));

    const { rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({
          conversationId,
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1' } },
    );

    act(() => {
      rerender({ conversationId: 'convo-2' });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'Hello, world!');
  });

  it('saves the current textarea content before switching away', () => {
    const textAreaRef = makeTextAreaRef('draft in progress');

    const { rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({ conversationId, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-1' } },
    );

    act(() => {
      rerender({ conversationId: 'convo-2' });
    });

    expect(mockSetDraft).toHaveBeenCalledWith({ id: 'convo-1', value: 'draft in progress' });
  });

  it('preserves live text before replacement and saves it when switching away', () => {
    const textAreaRef = { current: document.createElement('textarea') };
    const { result, rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({ conversationId, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-1' } },
    );
    textAreaRef.current.value = 'original unsent draft';
    act(() => result.current.preserveText());
    textAreaRef.current.value = 'URL prompt';
    mockSetDraft.mockClear();
    act(() => rerender({ conversationId: 'convo-2' }));
    expect(mockSetDraft).toHaveBeenCalledWith({ id: 'convo-1', value: 'original unsent draft' });
    expect(mockSetDraft).not.toHaveBeenCalledWith({ id: 'convo-1', value: 'URL prompt' });
  });

  it('flushes an earlier input debounce without persisting the programmatic replacement', () => {
    jest.useFakeTimers();
    const textAreaRef = { current: document.createElement('textarea') };
    const { result, unmount } = renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );
    textAreaRef.current.value = 'unfinished typing';
    textAreaRef.current.dispatchEvent(new Event('input'));
    act(() => result.current.preserveText());
    textAreaRef.current.value = 'URL prompt';
    mockSetDraft.mockClear();
    unmount();
    expect(mockSetDraft).toHaveBeenCalledWith({ id: 'convo-1', value: 'unfinished typing' });
    expect(mockSetDraft).not.toHaveBeenCalledWith({ id: 'convo-1', value: 'URL prompt' });
    jest.useRealTimers();
  });

  it('persists a settled replacement in the current draft without native input', () => {
    const textAreaRef = { current: document.createElement('textarea') };
    const { result, rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({ conversationId, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-1' } },
    );
    textAreaRef.current.value = 'original draft';
    act(() => result.current.preserveText());
    textAreaRef.current.value = 'retained URL prompt';
    act(() => result.current.settleText('retained URL prompt', 'convo-1'));
    mockSetDraft.mockClear();
    act(() => rerender({ conversationId: 'convo-2' }));
    expect(mockSetDraft).toHaveBeenCalledWith({ id: 'convo-1', value: 'retained URL prompt' });
    expect(mockSetDraft).not.toHaveBeenCalledWith({ id: 'convo-1', value: 'original draft' });
  });

  it('settles into the requested new-chat draft without overwriting the departing source', () => {
    const textAreaRef = { current: document.createElement('textarea') };
    const { result, rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({ conversationId, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-1' } },
    );
    textAreaRef.current.value = 'original source draft';
    act(() => result.current.preserveText());
    textAreaRef.current.value = 'retained URL prompt';
    act(() => result.current.settleText('retained URL prompt', Constants.NEW_CONVO));
    expect(mockSetDraft).toHaveBeenCalledWith({
      id: Constants.NEW_CONVO,
      value: 'retained URL prompt',
    });
    mockSetDraft.mockClear();
    act(() => rerender({ conversationId: Constants.NEW_CONVO as string }));
    expect(mockSetDraft).toHaveBeenCalledWith({ id: 'convo-1', value: 'original source draft' });
    expect(mockSetDraft).not.toHaveBeenCalledWith({ id: 'convo-1', value: 'retained URL prompt' });
  });

  it('does not replace another live tab’s draft during settlement', () => {
    markTabLive('other-tab');
    setFilesDraft('convo-1', { fileIds: ['theirs'], pendingPastes: {}, tabId: 'other-tab' });
    const textAreaRef = { current: document.createElement('textarea') };
    mockSetDraft.mockImplementation(jest.requireActual('~/utils').setDraft);
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`, encodeBase64('their draft'));
    const { result } = renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );
    act(() => result.current.settleText('our URL prompt', 'convo-1'));
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`)).toBe(
      encodeBase64('their draft'),
    );
    mockSetDraft.mockReset();
  });

  it('resumes normal persistence when the user edits the programmatically replaced text', () => {
    jest.useFakeTimers();
    const textAreaRef = { current: document.createElement('textarea') };
    const { result } = renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );
    textAreaRef.current.value = 'original unsent draft';
    act(() => result.current.preserveText());
    textAreaRef.current.value = 'edited URL prompt';
    textAreaRef.current.dispatchEvent(new Event('input'));
    act(() => jest.advanceTimersByTime(25));
    expect(mockSetDraft).toHaveBeenLastCalledWith({ id: 'convo-1', value: 'edited URL prompt' });
    jest.useRealTimers();
  });

  it('does not overwrite another live tab’s draft while preserving replacement text', () => {
    markTabLive('other-tab');
    setFilesDraft('convo-1', { fileIds: ['theirs'], pendingPastes: {}, tabId: 'other-tab' });
    const textAreaRef = { current: document.createElement('textarea') };
    mockSetDraft.mockImplementation(jest.requireActual('~/utils').setDraft);
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`, encodeBase64('their draft'));
    const { result } = renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );
    textAreaRef.current.value = 'our text';
    act(() => result.current.preserveText());
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`)).toBe(
      encodeBase64('their draft'),
    );
    mockSetDraft.mockReset();
  });

  it('restores an incomplete pasted-text upload into the composer after reload', () => {
    mockGetDraft.mockReturnValue('before  after');
    setFilesDraft('convo-1', {
      fileIds: ['pending-paste-file'],
      pendingPastes: {
        'pending-paste-file': {
          text: 'recovered pasted text',
          selectionStart: 7,
        },
      },
    });

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'before recovered pasted text after');
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`)).toBe(
      encodeBase64('before recovered pasted text after'),
    );
    expect(getFilesDraft('convo-1')).toEqual({ fileIds: [], pendingPastes: {} });
  });

  it('does not recover a paste whose upload is still in flight', () => {
    (hasInFlightUpload as jest.Mock).mockReturnValue(true);
    mockGetDraft.mockReturnValue('before  after');
    setFilesDraft('convo-1', {
      fileIds: ['pending-paste-file'],
      pendingPastes: {
        'pending-paste-file': {
          text: 'recovered pasted text',
          selectionStart: 7,
        },
      },
    });

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'before  after');
    expect(getFilesDraft('convo-1').pendingPastes['pending-paste-file']?.text).toBe(
      'recovered pasted text',
    );
  });

  it('replaces a stale selected range when recovering a pending paste after reload', () => {
    mockGetDraft.mockReturnValue('before selected after');
    setFilesDraft('convo-1', {
      fileIds: ['pending-paste-file'],
      pendingPastes: {
        'pending-paste-file': {
          text: 'recovered pasted text',
          selectionStart: 7,
          selectionEnd: 15,
          replacedText: 'selected',
        },
      },
    });

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'before recovered pasted text after');
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`)).toBe(
      encodeBase64('before recovered pasted text after'),
    );
  });

  it('rebases two pending replacements so the earlier paste is not restored stale', () => {
    mockGetDraft.mockReturnValue('AAAA BBBB CCCC');
    setFilesDraft('convo-1', {
      fileIds: ['end-file', 'start-file'],
      pendingPastes: {
        'end-file': {
          text: 'END',
          selectionStart: 10,
          replacedText: 'CCCC',
          sequence: 1,
        },
        'start-file': {
          text: 'START',
          selectionStart: 0,
          replacedText: 'AAAA',
          sequence: 2,
        },
      },
    });

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'START BBBB END');
  });
});

describe('useAutoSave — ask-answer draft swap', () => {
  const askDraftId = getAskAnswerDraftId('action-1');
  const pendingTextKey = `${LocalStorageKeys.TEXT_DRAFT}${Constants.PENDING_CONVO}`;

  afterEach(() => {
    localStorage.clear();
  });

  it('stashes the conversation draft and empties the box when answer mode takes the key', () => {
    const textAreaRef = makeTextAreaRef('half-typed message');

    const { rerender } = renderHook(
      ({ draftId }: { draftId: string | null }) =>
        useAutoSave({
          conversationId: 'convo-1',
          draftId,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { draftId: null as string | null } },
    );

    act(() => {
      rerender({ draftId: askDraftId });
    });

    expect(mockSetDraft).toHaveBeenCalledWith({ id: 'convo-1', value: 'half-typed message' });
    expect(mockSetValue).toHaveBeenLastCalledWith('text', '');
  });

  it('wins over the PENDING_CONVO redirect without migrating the pending draft', () => {
    // A question pause happens mid-run (isSubmitting), where drafts normally
    // go to PENDING_CONVO. The ask key must take over AND be exempt from the
    // PENDING → new-id migration, which would move-and-delete the very draft
    // the swap-back is supposed to restore.
    localStorage.setItem(pendingTextKey, encodeBase64('pre-pause draft'));
    const textAreaRef = makeTextAreaRef('mid-run typing');

    const { rerender } = renderHook(
      ({ draftId }: { draftId: string | null }) =>
        useAutoSave({
          conversationId: 'convo-1',
          isSubmitting: true,
          draftId,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { draftId: null as string | null } },
    );

    act(() => {
      rerender({ draftId: askDraftId });
    });

    expect(mockSetDraft).toHaveBeenCalledWith({
      id: Constants.PENDING_CONVO,
      value: 'mid-run typing',
    });
    expect(localStorage.getItem(pendingTextKey)).toBe(encodeBase64('pre-pause draft'));
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}${askDraftId}`)).toBeNull();
  });

  it('restores the stashed draft when the question resolves', () => {
    mockGetDraft.mockImplementation((id: string) =>
      id === Constants.PENDING_CONVO ? 'pre-pause draft' : '',
    );

    const { rerender } = renderHook(
      ({ draftId }: { draftId: string | null }) =>
        useAutoSave({
          conversationId: 'convo-1',
          isSubmitting: true,
          draftId,
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { draftId: askDraftId as string | null } },
    );

    act(() => {
      rerender({ draftId: null });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'pre-pause draft');
  });

  it('restores a half-typed answer for the same question (reload while paused)', () => {
    mockGetDraft.mockImplementation((id: string) => (id === askDraftId ? 'half-typed answer' : ''));

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        draftId: askDraftId,
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'half-typed answer');
  });
});

describe('useAutoSave: leaving answer mode on run end', () => {
  const actualUtils = jest.requireActual('~/utils');
  const askDraftId = getAskAnswerDraftId('action-1');
  const attachedRecord = {
    file_id: 'attached-file',
    filename: 'notes.txt',
    filepath: '/files/notes.txt',
    type: 'text/plain',
    bytes: 12,
    object: 'file',
    usage: 0,
    user: 'user-1',
  };
  const pastedRecord = {
    file_id: 'pasted-file',
    filename: 'pasted-text.txt',
    filepath: '/files/pasted-text.txt',
    type: 'text/plain',
    bytes: 40,
    object: 'file',
    usage: 0,
    user: 'user-1',
  };

  beforeEach(() => {
    mockGetDraft.mockImplementation(actualUtils.getDraft);
    mockSetDraft.mockImplementation(actualUtils.setDraft);
    (clearDraft as jest.Mock).mockImplementation(actualUtils.clearDraft);
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
  });

  afterEach(() => {
    mockGetDraft.mockReset();
    mockSetDraft.mockReset();
    (clearDraft as jest.Mock).mockReset();
    (clearAllDrafts as jest.Mock).mockReset();
    mockSetValue.mockReset();
    window.history.replaceState({}, '', '/');
  });

  const makeLiveTextarea = () => {
    const textarea = document.createElement('textarea');
    mockSetValue.mockImplementation((_name: string, value: string) => {
      textarea.value = value;
    });
    return textarea;
  };

  it.each([
    {
      label: 'existing chat, half-typed answer, simultaneous end',
      initialConvo: 'convo-1',
      finalConvo: 'convo-1',
      adopt: false,
      answer: 'half-typed answer',
      twoStep: false,
    },
    {
      label: 'existing chat, empty answer, simultaneous end',
      initialConvo: 'convo-1',
      finalConvo: 'convo-1',
      adopt: false,
      answer: '',
      twoStep: false,
    },
    {
      label: 'existing chat, half-typed answer, two-step end',
      initialConvo: 'convo-1',
      finalConvo: 'convo-1',
      adopt: false,
      answer: 'half-typed answer',
      twoStep: true,
    },
    {
      label: 'new chat adopted before pause, half-typed answer',
      initialConvo: Constants.NEW_CONVO as string,
      finalConvo: 'convo-new-1',
      adopt: true,
      answer: 'half-typed answer',
      twoStep: false,
    },
    {
      label: 'new chat assigned simultaneously with pause, half-typed answer',
      initialConvo: Constants.NEW_CONVO as string,
      finalConvo: 'convo-new-2',
      adopt: false,
      answer: 'half-typed answer',
      twoStep: false,
    },
  ])(
    'keeps the put-aside message, files, and pasted text when the run ends ($label)',
    ({ initialConvo, finalConvo, adopt, answer, twoStep }) => {
      window.history.replaceState({}, '', `/c/${initialConvo}`);
      const textarea = makeLiveTextarea();
      const textAreaRef = { current: textarea };
      (useGetFiles as jest.Mock).mockReturnValue({ data: [attachedRecord, pastedRecord] });

      const { result, rerender, unmount } = renderHook(
        ({
          conversationId,
          draftId,
          isSubmitting,
        }: {
          conversationId: string;
          draftId: string | null;
          isSubmitting: boolean;
        }) => {
          const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
          useAutoSave({
            conversationId,
            draftId,
            isSubmitting,
            textAreaRef,
            files,
            setFiles,
          });
          return { files, setFiles };
        },
        {
          initialProps: {
            conversationId: initialConvo,
            draftId: null as string | null,
            isSubmitting: true,
          },
        },
      );

      // Put aside message text, an attached file, a completed paste, and an uncompleted pending paste.
      textarea.value = 'put-aside  message';
      actualUtils.setDraft({ id: Constants.PENDING_CONVO, value: 'put-aside  message' });
      markPastedTextFile(pastedRecord.file_id);
      setFilesDraft(Constants.PENDING_CONVO, {
        fileIds: [attachedRecord.file_id, pastedRecord.file_id, 'pending-paste-id'],
        pastedTextIds: [pastedRecord.file_id],
        textPreviews: { [pastedRecord.file_id]: 'completed paste preview' },
        pendingPastes: {
          'pending-paste-id': {
            text: '[pasted block]',
            selectionStart: 10,
            replacedApplied: true,
            anchorBefore: 'put-aside ',
            anchorAfter: ' message',
          },
        },
      });
      act(() => {
        result.current.setFiles(
          new Map<string, ExtendedFile>([
            [attachedRecord.file_id, { ...attachedRecord, size: 12, progress: 1, attached: true }],
            [pastedRecord.file_id, { ...pastedRecord, size: 40, progress: 1, attached: true }],
          ]),
        );
      });

      if (adopt) {
        const launch = { conversationId: initialConvo };
        bindComposerLaunch(launch, 0);
        expect(adoptComposerConversation(launch, finalConvo, 0)).toBe(true);
        window.history.replaceState({}, '', `/c/${finalConvo}`);
        act(() => rerender({ conversationId: finalConvo, draftId: null, isSubmitting: true }));
      } else if (finalConvo !== initialConvo) {
        window.history.replaceState({}, '', `/c/${finalConvo}`);
      }

      // Enter answer mode and type the answer.
      act(() => rerender({ conversationId: finalConvo, draftId: askDraftId, isSubmitting: true }));
      expect(textarea.value).toBe('');
      textarea.value = answer;

      // Run ends while the answer is in the field.
      if (twoStep) {
        act(() => rerender({ conversationId: finalConvo, draftId: null, isSubmitting: true }));
        act(() => rerender({ conversationId: finalConvo, draftId: null, isSubmitting: false }));
      } else {
        act(() => rerender({ conversationId: finalConvo, draftId: null, isSubmitting: false }));
      }

      expect(textarea.value).toBe('put-aside [pasted block] message');
      expect(actualUtils.getDraft(finalConvo)).toBe('put-aside [pasted block] message');
      expect(actualUtils.getDraft(askDraftId)).toBe(answer);
      expect(result.current.files.has(attachedRecord.file_id)).toBe(true);
      expect(result.current.files.has(pastedRecord.file_id)).toBe(true);
      expect(getFilesDraft(finalConvo).pastedTextIds).toContain(pastedRecord.file_id);
      unmount();
    },
  );

  it('keeps both drafts when switching to another chat and returning after the run ended', () => {
    const textarea = makeLiveTextarea();
    const textAreaRef = { current: textarea };

    const { rerender, unmount } = renderHook(
      ({
        conversationId,
        draftId,
        isSubmitting,
      }: {
        conversationId: string;
        draftId: string | null;
        isSubmitting: boolean;
      }) =>
        useAutoSave({
          conversationId,
          draftId,
          isSubmitting,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      {
        initialProps: {
          conversationId: 'convo-1',
          draftId: null as string | null,
          isSubmitting: true,
        },
      },
    );

    textarea.value = 'put-aside message';
    act(() => rerender({ conversationId: 'convo-1', draftId: askDraftId, isSubmitting: true }));
    textarea.value = 'half-typed answer';

    // Switch to another chat and type a draft there while convo-1 finishes in the background.
    act(() => rerender({ conversationId: 'convo-2', draftId: null, isSubmitting: false }));
    expect(actualUtils.getDraft(askDraftId)).toBe('half-typed answer');
    textarea.value = 'draft in convo-2';

    // Switch back to convo-1 after its run has ended.
    act(() => rerender({ conversationId: 'convo-1', draftId: null, isSubmitting: false }));

    expect(textarea.value).toBe('put-aside message');
    expect(actualUtils.getDraft('convo-1')).toBe('put-aside message');
    expect(actualUtils.getDraft('convo-2')).toBe('draft in convo-2');
    unmount();
  });

  it('restores the put-aside message after a reload once the run has ended', () => {
    const textarea = makeLiveTextarea();
    const textAreaRef = { current: textarea };
    (useGetFiles as jest.Mock).mockReturnValue({ data: [attachedRecord] });
    actualUtils.setDraft({ id: Constants.PENDING_CONVO, value: 'put-aside message' });
    setFilesDraft(Constants.PENDING_CONVO, {
      fileIds: [attachedRecord.file_id],
      pendingPastes: {},
    });
    actualUtils.setDraft({ id: askDraftId, value: 'half-typed answer' });

    const { result, unmount } = renderHook(() => {
      const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
      useAutoSave({
        conversationId: 'convo-1',
        draftId: null,
        isSubmitting: false,
        textAreaRef,
        files,
        setFiles,
      });
      return files;
    });

    expect(textarea.value).toBe('put-aside message');
    expect(actualUtils.getDraft('convo-1')).toBe('put-aside message');
    expect(result.current.has(attachedRecord.file_id)).toBe(true);
    unmount();
  });

  it.each(['foreign-destination', 'foreign-both'] as const)(
    'two tabs (%s): preserves foreign drafts and never leaves the typed answer in the composer',
    (scenario) => {
      markTabLive('other-tab');
      const textarea = makeLiveTextarea();
      const textAreaRef = { current: textarea };

      const { rerender, unmount } = renderHook(
        ({ draftId, isSubmitting }: { draftId: string | null; isSubmitting: boolean }) =>
          useAutoSave({
            conversationId: 'convo-1',
            draftId,
            isSubmitting,
            textAreaRef,
            files: new Map(),
            setFiles: jest.fn(),
          }),
        { initialProps: { draftId: null as string | null, isSubmitting: true } },
      );

      if (scenario === 'foreign-destination') {
        textarea.value = 'put-aside message';
        actualUtils.setDraft({ id: Constants.PENDING_CONVO, value: 'put-aside message' });
      } else {
        setFilesDraft(Constants.PENDING_CONVO, {
          fileIds: ['other-pending-file'],
          pendingPastes: {},
          tabId: 'other-tab',
        });
      }
      localStorage.setItem(
        `${LocalStorageKeys.TEXT_DRAFT}convo-1`,
        encodeBase64('other tab draft'),
      );
      setFilesDraft('convo-1', {
        fileIds: ['other-convo-file'],
        pendingPastes: {},
        tabId: 'other-tab',
      });

      act(() => rerender({ draftId: askDraftId, isSubmitting: true }));
      textarea.value = 'half-typed answer';

      act(() => rerender({ draftId: null, isSubmitting: false }));

      expect(actualUtils.getDraft(askDraftId)).toBe('half-typed answer');
      expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}convo-1`)).toBe(
        encodeBase64('other tab draft'),
      );
      expect(textarea.value).toBe(scenario === 'foreign-destination' ? 'put-aside message' : '');
      markTabGone('other-tab');
      unmount();
    },
  );

  it('keeps the restored message and file when a queued message immediately starts the next run', () => {
    const textarea = makeLiveTextarea();
    const textAreaRef = { current: textarea };
    (useGetFiles as jest.Mock).mockReturnValue({ data: [attachedRecord] });

    const { result, rerender, unmount } = renderHook(
      ({ draftId, isSubmitting }: { draftId: string | null; isSubmitting: boolean }) => {
        const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
        useAutoSave({
          conversationId: 'convo-1',
          draftId,
          isSubmitting,
          textAreaRef,
          files,
          setFiles,
        });
        return { files, setFiles };
      },
      { initialProps: { draftId: null as string | null, isSubmitting: true } },
    );

    textarea.value = 'put-aside message';
    actualUtils.setDraft({ id: Constants.PENDING_CONVO, value: 'put-aside message' });
    setFilesDraft(Constants.PENDING_CONVO, {
      fileIds: [attachedRecord.file_id],
      pendingPastes: {},
    });
    act(() => {
      result.current.setFiles(
        new Map<string, ExtendedFile>([
          [attachedRecord.file_id, { ...attachedRecord, size: 12, progress: 1, attached: true }],
        ]),
      );
    });

    act(() => rerender({ draftId: askDraftId, isSubmitting: true }));
    textarea.value = 'half-typed answer';

    // Run ends, then a queued message immediately starts the next run.
    act(() => rerender({ draftId: null, isSubmitting: false }));
    expect(textarea.value).toBe('put-aside message');
    expect(result.current.files.has(attachedRecord.file_id)).toBe(true);

    act(() => rerender({ draftId: null, isSubmitting: true }));
    expect(textarea.value).toBe('put-aside message');
    expect(result.current.files.has(attachedRecord.file_id)).toBe(true);
    expect(actualUtils.getDraft(Constants.PENDING_CONVO)).toBe('put-aside message');
    unmount();
  });
});

describe('useAutoSave — debounced autosave', () => {
  /** Grabs the `input` listener the hook registered on the textarea. */
  const getInputListener = (textAreaRef: React.RefObject<HTMLTextAreaElement>) =>
    (textAreaRef.current!.addEventListener as unknown as jest.Mock).mock.calls.find(
      ([event]) => event === 'input',
    )![1] as (e: unknown) => void;

  afterEach(() => {
    jest.useRealTimers();
  });

  it('flushes the live composer value, not the value captured when typing', () => {
    jest.useFakeTimers();
    // A run is active, so the draft is keyed under PENDING_CONVO.
    const textAreaRef = makeTextAreaRef('queued follow up');
    renderHook(() =>
      useAutoSave({
        isSubmitting: true,
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    act(() => {
      getInputListener(textAreaRef)({ target: { value: 'queued follow up' } });
    });

    // A during-run steer/queue took the text and cleared the composer inside
    // the 25ms debounce window. The in-flight write must not resurrect it:
    // run end migrates a surviving pending draft back into the textarea.
    textAreaRef.current!.value = '';
    act(() => {
      jest.advanceTimersByTime(50);
    });

    expect(mockSetDraft).toHaveBeenLastCalledWith({
      id: Constants.PENDING_CONVO,
      value: '',
    });
  });

  it('still saves typed text when the composer is untouched', () => {
    jest.useFakeTimers();
    const textAreaRef = makeTextAreaRef('still typing');
    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    act(() => {
      getInputListener(textAreaRef)({ target: { value: 'still typing' } });
      jest.advanceTimersByTime(50);
    });

    expect(mockSetDraft).toHaveBeenLastCalledWith({ id: 'convo-1', value: 'still typing' });
  });
});

describe('useAutoSave — typing as a run finishes', () => {
  /** Real storage for these, because the loss is in what the record holds at the moment the key
   * changes: a mock that answers every read with the same string cannot express it. */
  const actualUtils = jest.requireActual('~/utils');

  const getInputListener = (textAreaRef: React.RefObject<HTMLTextAreaElement>) =>
    (textAreaRef.current!.addEventListener as unknown as jest.Mock).mock.calls.find(
      ([event]) => event === 'input',
    )![1] as (e: unknown) => void;

  /** Types into the composer the way the browser does: the value is already there when the event
   * fires, so a debounced write reads it whether or not the event carried it. */
  const type = (textAreaRef: React.RefObject<HTMLTextAreaElement>, value: string) => {
    textAreaRef.current!.value = value;
    getInputListener(textAreaRef)({ target: { value } });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    mockGetDraft.mockImplementation(actualUtils.getDraft);
    mockSetDraft.mockImplementation(actualUtils.setDraft);
  });

  afterEach(() => {
    jest.useRealTimers();
    /** Hand the rest of the suite its stubs back. An implementation set here outlives the block,
     * and a real `setDraft` leaking into a later test writes records that test never asked for. */
    mockGetDraft.mockReset();
    mockSetDraft.mockReset();
  });

  /** The conversation's key is longer than the pending one, so storage that is full refuses the
   * move. The words stay with the conversation, and once sent they do not come back. */
  it('keeps the words when storage has no room to move them after a run', () => {
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
    const textAreaRef = makeTextAreaRef();
    mockSetValue.mockImplementation((_name: string, value: string) => {
      textAreaRef.current!.value = value;
    });
    const realSetItem = Storage.prototype.setItem;
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === `${LocalStorageKeys.TEXT_DRAFT}convo-1`) {
        throw new Error('quota exceeded');
      }
      realSetItem.call(this, key, value);
    });
    const { result, rerender } = renderHook(
      (props: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({ ...props, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-1', isSubmitting: true } },
    );
    act(() => {
      type(textAreaRef, 'typed while it ran');
      jest.advanceTimersByTime(30);
    });

    act(() => rerender({ conversationId: 'convo-1', isSubmitting: false }));
    expect(textAreaRef.current!.value).toBe('typed while it ran');

    /** Visiting another conversation and coming back. */
    act(() => rerender({ conversationId: 'convo-2', isSubmitting: false }));
    act(() => rerender({ conversationId: 'convo-1', isSubmitting: false }));
    expect(textAreaRef.current!.value).toBe('typed while it ran');

    act(() => {
      textAreaRef.current!.value = '';
      result.current.consumeDraft();
    });
    act(() => rerender({ conversationId: 'convo-2', isSubmitting: false }));
    act(() => rerender({ conversationId: 'convo-1', isSubmitting: false }));
    expect(textAreaRef.current!.value).toBe('');

    setItem.mockRestore();
    mockSetValue.mockReset();
    (clearAllDrafts as jest.Mock).mockReset();
  });

  /** After a reload, recovering a paste moves its text from the attachment record to the draft. */
  it('keeps recovered pasted text when storage has no room for it in the draft', () => {
    const textAreaRef = makeTextAreaRef();
    mockSetValue.mockImplementation((_name: string, value: string) => {
      textAreaRef.current!.value = value;
    });
    actualUtils.setDraft({ id: 'convo-paste', value: 'see ' });
    setFilesDraft('convo-paste', {
      fileIds: ['paste-file'],
      pendingPastes: { 'paste-file': { text: 'the log', selectionStart: 4 } },
    });
    const realSetItem = Storage.prototype.setItem;
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === `${LocalStorageKeys.TEXT_DRAFT}convo-paste` && value.length > 8) {
        throw new Error('quota exceeded');
      }
      realSetItem.call(this, key, value);
    });

    const { rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({ conversationId, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-paste' } },
    );
    expect(textAreaRef.current!.value).toBe('see the log');
    act(() => rerender({ conversationId: 'convo-2' }));
    act(() => rerender({ conversationId: 'convo-paste' }));
    expect(textAreaRef.current!.value).toBe('see the log');

    actualUtils.clearDraft('convo-paste');
    setItem.mockRestore();
    mockSetValue.mockReset();
  });

  /** A URL prompt takes the field for a moment, and the reader's words are only in the draft. */
  it('keeps the words a URL prompt replaced when the run ends', () => {
    const textAreaRef = makeTextAreaRef();
    const { result, rerender } = renderHook(
      (props: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({ ...props, textAreaRef, files: new Map(), setFiles: jest.fn() }),
      { initialProps: { conversationId: 'convo-url', isSubmitting: true } },
    );
    act(() => {
      type(textAreaRef, 'my own words');
      jest.advanceTimersByTime(30);
    });
    act(() => result.current.preserveText());
    textAreaRef.current!.value = 'URL prompt';

    act(() => rerender({ conversationId: 'convo-url', isSubmitting: false }));

    expect(actualUtils.getDraft('convo-url')).toBe('my own words');
  });

  /** A send empties the composer before its run starts. Words still in it when a run starts were
   * not sent: the reader reran a reply from its row, or a run started somewhere else reached this
   * conversation. Restoring the (empty) pending record over them took them out of the field, and
   * the end of the run cleared the conversation's record, their only copy. */
  it('keeps a draft the composer holds when a run it did not send starts', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: false } },
    );
    act(() => {
      type(textAreaRef, 'not sent yet');
      jest.advanceTimersByTime(50);
    });
    mockSetValue.mockClear();

    act(() => {
      rerender({ isSubmitting: true });
    });

    /** Nothing is put in the field in their place, and they are kept for the run's duration. */
    expect(mockSetValue).not.toHaveBeenCalled();
    expect(textAreaRef.current!.value).toBe('not sent yet');
    expect(actualUtils.getDraft(actualUtils.getPendingDraftId(0))).toBe('not sent yet');

    act(() => {
      rerender({ isSubmitting: false });
    });

    /** And they are the conversation's draft again once it ends. */
    expect(actualUtils.getDraft('convo-1')).toBe('not sent yet');
    expect(mockSetValue).not.toHaveBeenCalledWith('text', '');
  });

  it.each([
    'drafted before the rerun',
    'drafted before the rerun, then finished',
    'rewritten before it was queued',
  ])('does not bring back words queued during a rerun: %s', (queued) => {
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
    const textAreaRef = makeTextAreaRef();
    const { result, rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: false } },
    );
    act(() => {
      type(textAreaRef, 'drafted before the rerun');
      jest.advanceTimersByTime(50);
      rerender({ isSubmitting: true });
    });
    /** The run re-keyed the composer, so its newest listener is the one still attached. */
    const [, listen] = (textAreaRef.current!.addEventListener as unknown as jest.Mock).mock.calls
      .filter(([event]) => event === 'input')
      .at(-1)!;
    act(() => {
      textAreaRef.current!.value = queued;
      listen({ target: { value: queued } });
      jest.advanceTimersByTime(50);
    });
    expect(actualUtils.getDraft(actualUtils.getPendingDraftId(0))).toBe(queued);
    act(() => {
      result.current.consumeDraft();
      textAreaRef.current!.value = '';
    });
    act(() => {
      rerender({ isSubmitting: false });
    });

    expect(actualUtils.getDraft('convo-1') ?? '').toBe('');
    expect(mockSetValue).toHaveBeenLastCalledWith('text', '');
  });

  it('keeps the draft of another chat that reads like the one a rerun carried', () => {
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
    const textAreaRef = makeTextAreaRef();
    const { result, rerender } = renderHook(
      ({ conversationId, isSubmitting }: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1', isSubmitting: false } },
    );
    act(() => {
      type(textAreaRef, 'looks good');
      jest.advanceTimersByTime(50);
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    actualUtils.setDraft({ id: 'convo-2', value: 'looks good' });
    act(() => {
      rerender({ conversationId: 'convo-2', isSubmitting: true });
    });
    act(() => {
      textAreaRef.current!.value = 'something else';
      result.current.consumeDraft();
    });

    expect(actualUtils.getDraft('convo-2')).toBe('looks good');
  });

  it('forgets the words a rerun carried once it has ended', () => {
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
    const textAreaRef = makeTextAreaRef();
    const { result, rerender } = renderHook(
      ({ conversationId, isSubmitting }: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1', isSubmitting: false } },
    );
    act(() => {
      type(textAreaRef, 'continue');
      jest.advanceTimersByTime(50);
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    act(() => {
      rerender({ conversationId: 'convo-1', isSubmitting: false });
    });
    act(() => {
      rerender({ conversationId: 'convo-2', isSubmitting: false });
    });
    /** A run started elsewhere is found under way on the way back. */
    textAreaRef.current!.value = '';
    act(() => {
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    act(() => {
      textAreaRef.current!.value = 'continue with the next step';
      result.current.consumeDraft();
    });

    expect(actualUtils.getDraft('convo-1')).toBe('continue');
  });

  it.each([false, true])(
    'drops the rerun copy after another chat was opened while the run went on (it runs too: %s)',
    (runs) => {
      (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
      const textAreaRef = makeTextAreaRef();
      const { result, rerender } = renderHook(
        ({ conversationId, isSubmitting }: { conversationId: string; isSubmitting: boolean }) =>
          useAutoSave({
            isSubmitting,
            conversationId,
            textAreaRef,
            files: new Map(),
            setFiles: jest.fn(),
          }),
        { initialProps: { conversationId: 'convo-1', isSubmitting: false } },
      );
      act(() => {
        type(textAreaRef, 'drafted before the rerun');
        jest.advanceTimersByTime(50);
        rerender({ conversationId: 'convo-1', isSubmitting: true });
      });
      act(() => {
        rerender({ conversationId: 'convo-2', isSubmitting: false });
      });
      act(() => {
        rerender({ conversationId: 'convo-2', isSubmitting: runs });
      });
      act(() => {
        rerender({ conversationId: 'convo-1', isSubmitting: true });
      });
      act(() => {
        textAreaRef.current!.value = 'drafted before the rerun, then finished';
        result.current.consumeDraft();
      });

      expect(actualUtils.getDraft('convo-1') ?? '').toBe('');
    },
  );

  it('keeps a draft once the run that copied it has ended out of sight', () => {
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
    const textAreaRef = makeTextAreaRef();
    const { result, rerender } = renderHook(
      ({ conversationId, isSubmitting }: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1', isSubmitting: false } },
    );
    act(() => {
      type(textAreaRef, 'continue');
      jest.advanceTimersByTime(50);
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    /** Its run ends while another chat is shown, then it is read again and left. */
    for (const conversationId of ['convo-2', 'convo-1', 'convo-2']) {
      act(() => {
        rerender({ conversationId, isSubmitting: false });
      });
    }
    textAreaRef.current!.value = '';
    act(() => {
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    act(() => {
      textAreaRef.current!.value = 'continue with the next step';
      result.current.consumeDraft();
    });

    expect(actualUtils.getDraft('convo-1')).toBe('continue');
  });

  it('keeps an unsent draft when other words are queued after a visit elsewhere', () => {
    (clearAllDrafts as jest.Mock).mockImplementation(actualUtils.clearAllDrafts);
    const textAreaRef = makeTextAreaRef();
    const { result, rerender } = renderHook(
      ({ conversationId, isSubmitting }: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId,
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1', isSubmitting: false } },
    );
    act(() => {
      type(textAreaRef, 'important draft');
      jest.advanceTimersByTime(50);
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    act(() => {
      rerender({ conversationId: 'convo-2', isSubmitting: false });
    });
    /** A send there consumes the temporary key both chats use. */
    actualUtils.clearAllDrafts(actualUtils.getPendingDraftId(0));
    textAreaRef.current!.value = '';
    act(() => {
      rerender({ conversationId: 'convo-1', isSubmitting: true });
    });
    act(() => {
      textAreaRef.current!.value = 'a quick question';
      result.current.consumeDraft();
    });

    expect(actualUtils.getDraft('convo-1')).toBe('important draft');
  });

  it('still restores the pending draft when a run starts under an empty composer', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: false } },
    );
    mockSetValue.mockClear();

    act(() => {
      rerender({ isSubmitting: true });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', '');
  });

  /** A composer drawn with words already in it, as one beside the chat is when the layout draws
   * it again, has no earlier conversation those words could belong to. An empty record is not a
   * draft to put in their place. */
  it('keeps the words a composer is drawn with when there is no draft to restore', () => {
    const textAreaRef = makeTextAreaRef();
    textAreaRef.current!.value = 'handed to it';

    renderHook(() =>
      useAutoSave({
        isSubmitting: true,
        conversationId: 'convo-1',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).not.toHaveBeenCalledWith('text', '');
    expect(actualUtils.getDraft(actualUtils.getPendingDraftId(0))).toBe('handed to it');
  });

  /** The reported bug. The composer is keyed under PENDING while a run streams and under the
   * conversation once it ends, and the key change tore off whatever the 25ms debounce had not
   * written yet: the pending record still held the previous flush, run end migrated that record,
   * and the restore put it back over the composer. Every keystroke since the last flush was
   * silently rolled back mid-sentence. */
  it('keeps the keystrokes the debounce had not written when the run ends', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    act(() => {
      type(textAreaRef, 'my follow up');
      jest.advanceTimersByTime(50);
    });

    /** Still typing when the response lands, inside the debounce window. */
    act(() => {
      type(textAreaRef, 'my follow up question');
      rerender({ isSubmitting: false });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'my follow up question');
    expect(actualUtils.getDraft('convo-1')).toBe('my follow up question');
  });

  it('keeps the whole message when the run ends before anything was written', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    act(() => {
      type(textAreaRef, 'a whole sentence typed quickly');
      rerender({ isSubmitting: false });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'a whole sentence typed quickly');
  });

  /** A debounced record can still lag the character visible in the composer at run end. */
  it('keeps a single character typed as the run ends', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    act(() => {
      type(textAreaRef, 'k');
      rerender({ isSubmitting: false });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'k');
  });

  /** The same key change in the other direction. `useSubmitMessage` asks and then resets the form
   * in one handler, so the composer is already empty when the render that flips to PENDING lands:
   * the write flushed on the way out records the emptiness. Were it to record the sent text, run
   * end would migrate it straight back into the composer as a duplicate of the message. */
  it('does not keep the sent text as a draft when submitting mid-keystroke', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: false } },
    );

    act(() => {
      type(textAreaRef, 'sent message');
    });

    /** Submit: `ask` then `methods.reset()`, batched into the render that starts the run. */
    act(() => {
      textAreaRef.current!.value = '';
      rerender({ isSubmitting: true });
    });

    expect(actualUtils.getDraft('convo-1')).toBe('');
    expect(actualUtils.getDraft(Constants.PENDING_CONVO)).toBe('');
  });

  /** The other side of the same key change, and the reason the in-flight write was dropped rather
   * than flushed: a steer consumes the composer and clears it programmatically, and run end must
   * not put the just-sent text back. An empty composer has nothing to defend, so the record wins. */
  it('does not resurrect text a steer consumed as the run ended', () => {
    const textAreaRef = makeTextAreaRef();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-1',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    act(() => {
      type(textAreaRef, 'steered message');
      jest.advanceTimersByTime(50);
    });

    /** The steer took the text and emptied the composer, and dropped the pending draft with it. */
    act(() => {
      actualUtils.clearAllDrafts(Constants.PENDING_CONVO);
      type(textAreaRef, '');
      rerender({ isSubmitting: false });
    });

    expect(mockSetValue).toHaveBeenLastCalledWith('text', '');
    expect(actualUtils.getDraft('convo-1')).toBe('');
  });
});

describe('useAutoSave — side-by-side pending drafts', () => {
  const pane0PendingId = Constants.PENDING_CONVO;
  const pane1PendingId = `${Constants.PENDING_CONVO}:1`;

  it.each([0, 1].flatMap((index) => [false, true].map((explicit) => ({ index, explicit }))))(
    'keeps post-acknowledgement uploads through run end (pane $index, explicit $explicit)',
    ({ index, explicit }) => {
      window.history.replaceState({}, '', '/c/new');
      const file = {
        file_id: 'after-ack-file',
        progress: 1,
        size: 6,
        type: 'text/plain',
        ...(explicit ? { embedded: true, tool_resource: 'file_search' } : {}),
      };
      (useGetFiles as jest.Mock).mockReturnValue({ data: [{ ...file, bytes: 6 }] });
      const { result, rerender, unmount } = renderHook(
        ({ conversationId, isSubmitting }) => {
          const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
          useAutoSave({ index, conversationId, isSubmitting, files, setFiles });
          return { files, setFiles };
        },
        { initialProps: { conversationId: 'new', isSubmitting: true } },
      );
      const launch = { conversationId: 'new' };
      bindComposerLaunch(launch, index);
      expect(adoptComposerConversation(launch, 'saved-after-ack', index)).toBe(true);
      act(() => {
        window.history.replaceState({}, '', '/c/saved-after-ack');
        rerender({ conversationId: 'saved-after-ack', isSubmitting: true });
      });
      act(() => result.current.setFiles(new Map([['after-ack-file', file]])));
      const pendingId = getPendingDraftId(index);
      expect(getFilesDraft(pendingId).fileIds).toContain('after-ack-file');
      act(() => rerender({ conversationId: 'saved-after-ack', isSubmitting: false }));
      expect(result.current.files.get('after-ack-file')?.progress).toBe(1);
      expect(getFilesDraft('saved-after-ack').fileIds).toContain('after-ack-file');
      unmount();
      window.history.replaceState({}, '', '/');
    },
  );

  it('does not reattribute a pending draft to an unacknowledged destination', () => {
    window.history.replaceState({}, '', '/c/new');
    const { rerender, unmount } = renderHook(
      ({ conversationId, files }) =>
        useAutoSave({
          index: 40,
          conversationId,
          isSubmitting: true,
          files,
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'new', files: new Map<string, ExtendedFile>() } },
    );
    const pendingId = getPendingDraftId(40);
    setFilesDraft(pendingId, { fileIds: ['original-pending-file'], pendingPastes: {} });
    act(() => {
      window.history.replaceState({}, '', '/c/unrelated-destination');
      rerender({
        conversationId: 'unrelated-destination',
        files: new Map([['unrelated-file', { file_id: 'unrelated-file', progress: 1, size: 1 }]]),
      });
    });
    expect(getFilesDraft(pendingId).fileIds).toEqual(['original-pending-file']);
    unmount();
    window.history.replaceState({}, '', '/');
  });

  it('migrates only this pane pending file draft when a run finishes', () => {
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          index: 1,
          isSubmitting,
          conversationId: 'convo-side',
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    setFilesDraft(pane0PendingId, {
      fileIds: ['pane-0-file'],
      pendingPastes: {
        'pane-0-file': { text: 'pane 0 paste', selectionStart: 0 },
      },
    });
    setFilesDraft(pane1PendingId, {
      fileIds: ['pane-1-file'],
      pendingPastes: {
        'pane-1-file': { text: 'pane 1 paste', selectionStart: 0 },
      },
    });

    act(() => {
      rerender({ isSubmitting: false });
    });

    expect(getFilesDraft(pane0PendingId).pendingPastes['pane-0-file']?.text).toBe('pane 0 paste');
    expect(getFilesDraft(pane1PendingId)).toEqual({ fileIds: [], pendingPastes: {} });
    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'pane 1 paste');
  });

  it('recovers a pending paste the destination key has no room for', () => {
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          index: 1,
          isSubmitting,
          conversationId: 'convo-side',
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    setFilesDraft(pane1PendingId, {
      fileIds: ['pane-1-file'],
      pendingPastes: {
        'pane-1-file': { text: 'pane 1 paste', selectionStart: 0 },
      },
    });

    const realSetItem = Storage.prototype.setItem;
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === `${LocalStorageKeys.FILES_DRAFT}convo-side`) {
        throw new Error('quota exceeded');
      }
      realSetItem.call(this, key, value);
    });

    act(() => {
      rerender({ isSubmitting: false });
    });

    setItem.mockRestore();
    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'pane 1 paste');
    expect(getFilesDraft(pane1PendingId)).toEqual({ fileIds: [], pendingPastes: {} });
  });

  it('restores only this pane idle unsaved file draft', () => {
    mockGetDraft.mockImplementation((id: string) =>
      id === `${Constants.NEW_CONVO}:1` ? 'pane 1 draft' : 'pane 0 draft',
    );
    setFilesDraft(Constants.NEW_CONVO, {
      fileIds: ['pane-0-file'],
      pendingPastes: {
        'pane-0-file': { text: 'pane 0 paste', selectionStart: 0 },
      },
    });
    setFilesDraft(`${Constants.NEW_CONVO}:1`, {
      fileIds: ['pane-1-file'],
      pendingPastes: {
        'pane-1-file': { text: 'pane 1 paste', selectionStart: 12 },
      },
    });

    renderHook(() =>
      useAutoSave({
        index: 1,
        conversationId: Constants.NEW_CONVO as string,
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'pane 1 draftpane 1 paste');
    expect(getFilesDraft(Constants.NEW_CONVO).pendingPastes['pane-0-file']?.text).toBe(
      'pane 0 paste',
    );
    /** Writing the recovered text also claims a new chat's record for this tab. */
    expect(getFilesDraft(`${Constants.NEW_CONVO}:1`)).toMatchObject({
      fileIds: [],
      pendingPastes: {},
    });
  });
});

describe('useAutoSave — file cache updates', () => {
  const liveAttachment = {
    file_id: 'client-temp-id',
    type: 'image/png',
    size: 2048,
    progress: 0.9,
    preview: 'blob:local-preview',
    tool_resource: 'file_search',
    file: new File(['bytes'], 'cat.png', { type: 'image/png' }),
  };
  const persistedRecord = {
    file_id: 'server-file-id',
    temp_file_id: 'client-temp-id',
    filename: 'cat.png',
    filepath: '/images/cat.png',
    type: 'image/png',
    bytes: 2048,
    object: 'file',
    usage: 0,
    user: 'user-1',
    embedded: false,
  };

  const applySetFiles = (setFiles: jest.Mock, current: Map<string, unknown>) =>
    setFiles.mock.calls.reduce(
      (files, [update]) => (typeof update === 'function' ? update(files) : update),
      current,
    ) as Map<string, Record<string, unknown>>;

  /**
   * The file cache is rewritten on every upload and on every attachment an agent
   * emits mid-run, and this hook restores from it. An empty draft there means the
   * draft write has not caught up — not that the composer is empty — so clearing
   * would drop an attachment the user just added (and, with no text typed, leave
   * them with nothing submittable).
   */
  it.each([true, false])(
    'restores a completed unsent paste before persisting an empty mount (delayed list: %s)',
    (delayed) => {
      const record = { ...persistedRecord, type: 'text/plain', filename: 'pasted-text.txt' };
      setFilesDraft('new', {
        fileIds: ['client-temp-id'],
        pastedTextIds: ['client-temp-id'],
        textPreviews: { 'client-temp-id': 'exact saved snippet' },
        pendingPastes: {},
      });
      const hook = renderHook(
        ({ loaded }) => {
          (useGetFiles as jest.Mock).mockReturnValue({ data: loaded ? [record] : undefined });
          const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
          useAutoSave({
            conversationId: 'new',
            isSubmitting: false,
            textAreaRef: makeTextAreaRef(),
            files,
            setFiles,
          });
          return files;
        },
        { initialProps: { loaded: !delayed } },
      );
      expect(getFilesDraft('new').fileIds).toContain('client-temp-id');
      if (delayed) act(() => hook.rerender({ loaded: true }));
      expect(hook.result.current.get('client-temp-id')).toMatchObject({
        file_id: record.file_id,
        progress: 1,
        textPreview: 'exact saved snippet',
      });
      expect(getFilesDraft('new').fileIds).toContain('client-temp-id');
      hook.unmount();
    },
  );

  it('leaves live attachments alone when the file cache changes with no saved draft', () => {
    const setFiles = jest.fn();
    const files = new Map([['client-temp-id', liveAttachment]]);

    const { rerender } = renderHook(
      ({ fileList }: { fileList: unknown[] }) => {
        (useGetFiles as jest.Mock).mockReturnValue({ data: fileList });
        return useAutoSave({
          conversationId: 'convo-1',
          textAreaRef: makeTextAreaRef(),
          files,
          setFiles,
        });
      },
      { initialProps: { fileList: [] as unknown[] } },
    );

    setFiles.mockClear();
    /** The draft is gone the moment storage refuses or evicts the write — another
     * tab clearing it, a quota failure, private browsing. The attachment the user
     * just added is still in the composer either way. */
    localStorage.clear();
    act(() => {
      rerender({ fileList: [persistedRecord] });
    });

    expect(applySetFiles(setFiles, files).size).toBe(1);
  });

  /**
   * After a reload the live file map is empty until the server's file list arrives, and the
   * restore that rebuilds it needs that list. Saving the draft from the empty map in between
   * erased every attachment the draft held before it could be restored.
   */
  it('keeps the saved files draft until the file list has loaded, then restores it', () => {
    setFilesDraft('convo-1', { fileIds: ['server-file-id'], pendingPastes: {} });

    const { result, rerender } = renderHook(
      ({ fileList }: { fileList: unknown[] | undefined }) => {
        const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
        (useGetFiles as jest.Mock).mockReturnValue({ data: fileList });
        useAutoSave({
          conversationId: 'convo-1',
          textAreaRef: makeTextAreaRef(),
          files,
          setFiles,
        });
        return files;
      },
      { initialProps: { fileList: undefined as unknown[] | undefined } },
    );

    expect(getFilesDraft('convo-1').fileIds).toEqual(['server-file-id']);
    expect(result.current.size).toBe(0);

    act(() => {
      rerender({ fileList: [persistedRecord] });
    });

    expect(result.current.has('server-file-id')).toBe(true);
    expect(getFilesDraft('convo-1').fileIds).toEqual(['server-file-id']);
  });

  /**
   * The restore also lands on entries the composer still owns, so it has to layer
   * the persisted record over them rather than replace them: the blob preview the
   * chip renders from and the tool resource the upload was staged under exist only
   * locally, and `attached` decides whether removing the chip deletes the file.
   */
  it('layers the persisted record over a live attachment instead of replacing it', () => {
    const setFiles = jest.fn();
    const files = new Map([['client-temp-id', liveAttachment]]);
    setFilesDraft('convo-1', { fileIds: ['client-temp-id'], pendingPastes: {} });

    const { rerender } = renderHook(
      ({ fileList }: { fileList: unknown[] }) => {
        (useGetFiles as jest.Mock).mockReturnValue({ data: fileList });
        return useAutoSave({
          conversationId: 'convo-1',
          textAreaRef: makeTextAreaRef(),
          files,
          setFiles,
        });
      },
      { initialProps: { fileList: [] as unknown[] } },
    );

    /** Past the mount swap, which clears the composer itself before restoring. */
    setFiles.mockClear();
    act(() => {
      rerender({ fileList: [persistedRecord] });
    });

    const restored = applySetFiles(setFiles, files).get('client-temp-id');
    expect(restored).toMatchObject({
      file_id: 'server-file-id',
      filepath: '/images/cat.png',
      progress: 1,
      preview: 'blob:local-preview',
      tool_resource: 'file_search',
      attached: false,
    });
    expect(restored?.file).toBeInstanceOf(File);
  });

  it('rejects a restored file-map updater after its new-chat generation retires', () => {
    const setFiles = jest.fn();
    setFilesDraft('new:38', { fileIds: ['client-temp-id'], pendingPastes: {} });
    const host = renderHook(() => {
      (useGetFiles as jest.Mock).mockReturnValue({ data: [persistedRecord] });
      return useAutoSave({ index: 38, conversationId: 'new', files: new Map(), setFiles });
    });
    expect(applySetFiles(setFiles, new Map()).get('client-temp-id')?.progress).toBe(1);
    renewNewConversationDraftToken(38);
    expect(applySetFiles(setFiles, new Map()).size).toBe(0);
    host.unmount();
  });

  it('prunes a retired new-chat intent before cache recovery without live callbacks', () => {
    beginFileSearchUpload('client-temp-id', 'new');
    setFilesDraft('new', { fileIds: ['client-temp-id'], pendingPastes: {} });
    renewNewConversationDraftToken();
    const setFiles = jest.fn();
    const host = renderHook(() => {
      (useGetFiles as jest.Mock).mockReturnValue({
        data: [{ ...persistedRecord, embedded: true }],
      });
      return useAutoSave({ conversationId: 'new', files: new Map(), setFiles });
    });
    expect(applySetFiles(setFiles, new Map()).size).toBe(0);
    expect(getFilesDraft('new').fileIds).toEqual([]);
    expect(mockSetDraftEphemeralAgent).not.toHaveBeenCalled();
    host.unmount();
  });

  it('restores an inactive upload after its owned pending draft migrates home', async () => {
    const conversationId = 'migrated-saved-owner';
    const index = 41;
    window.history.replaceState({}, '', `/c/${conversationId}`);
    const pendingId = getPendingDraftId(index);
    const release = registerComposerDraft(index, conversationId, pendingId, {});
    const owner = captureComposerDraft(index, conversationId);
    setFilesDraft(pendingId, { fileIds: ['client-temp-id'], pendingPastes: {} });
    beginFileSearchUpload('client-temp-id', captureFileSearchUpload(conversationId, owner));
    release();
    await Promise.resolve();
    const host = renderHook(() => {
      const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
      (useGetFiles as jest.Mock).mockReturnValue({
        data: [{ ...persistedRecord, embedded: true }],
      });
      useAutoSave({ index, conversationId, files, setFiles });
      return files;
    });
    expect(owner()).toBe(false);
    expect(host.result.current.get('client-temp-id')?.progress).toBe(1);
    expect(getFilesDraft(conversationId).fileIds).toContain('client-temp-id');
    expect(getFilesDraft(pendingId).fileIds).toEqual([]);
    expect(mockSetDraftEphemeralAgent).toHaveBeenCalledWith(expect.any(Function));
    host.unmount();
    window.history.replaceState({}, '', '/');
  });

  it('marks a file restored from a draft alone as attached', () => {
    const setFiles = jest.fn();
    setFilesDraft('convo-1', { fileIds: ['client-temp-id'], pendingPastes: {} });

    renderHook(() => {
      (useGetFiles as jest.Mock).mockReturnValue({ data: [persistedRecord] });
      return useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles,
      });
    });

    expect(applySetFiles(setFiles, new Map()).get('client-temp-id')).toMatchObject({
      attached: true,
      progress: 1,
    });
  });

  it('prunes paste provenance ids that left the composer', () => {
    setFilesDraft('convo-1', {
      fileIds: ['live-file', 'removed-file'],
      pendingPastes: {},
      pastedTextIds: ['live-file', 'removed-file'],
    });
    const files = new Map([['live-file', { file_id: 'live-file', progress: 1, size: 0 }]]);

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files,
        setFiles: jest.fn(),
      }),
    );

    expect(getFilesDraft('convo-1').pastedTextIds).toEqual(['live-file']);
  });

  it('rebuilds paste provenance for a queued upload restored without a draft', () => {
    /** A paste queued during a run has its pending draft taken by `takeComposerDraft`, so Edit
     * message later restores the upload into an otherwise empty composer with nothing recording
     * that it was a generated paste. Unmarked, it reads as a shared attachment: removing it would
     * not delete it and New Chat would skip it, orphaning the unsent upload. */
    markPastedTextFile('queued-paste');
    setFilesDraft('convo-1', { fileIds: ['queued-paste'], pendingPastes: {} });
    const files = new Map([
      ['queued-paste', { file_id: 'queued-paste', progress: 1, size: 0, attached: true }],
    ]);

    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-1',
        textAreaRef: makeTextAreaRef(),
        files,
        setFiles: jest.fn(),
      }),
    );

    expect(getFilesDraft('convo-1').pastedTextIds).toEqual(['queued-paste']);
  });

  it('does not restore a files draft another open tab owns', () => {
    markTabLive('other-tab');
    mockGetDraft.mockImplementation((id: string) => (id === 'convo-2' ? 'other tab text' : ''));
    setFilesDraft('convo-2', {
      fileIds: ['other-tab-file'],
      pendingPastes: {},
      tabId: 'other-tab',
    });
    const setFiles = jest.fn();
    const { rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({
          conversationId,
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles,
        }),
      { initialProps: { conversationId: 'convo-1' } },
    );

    act(() => {
      rerender({ conversationId: 'convo-2' });
    });

    expect(mockSetValue).not.toHaveBeenCalledWith('text', 'other tab text');
    expect(getFilesDraft('convo-2').tabId).toBe('other-tab');
  });
  it('consumes the retained pending draft without clearing a foreign conversation draft', () => {
    markTabLive('other-tab');
    (clearAllDrafts as jest.Mock).mockImplementation(jest.requireActual('~/utils').clearAllDrafts);
    const { result, rerender, unmount } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-2',
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );
    setFilesDraft(Constants.PENDING_CONVO, { fileIds: ['ours'], pendingPastes: {} });
    setFilesDraft('convo-2', {
      fileIds: ['theirs'],
      pendingPastes: {},
      tabId: 'other-tab',
    });
    const pendingTextKey = `${LocalStorageKeys.TEXT_DRAFT}${Constants.PENDING_CONVO}`;
    const foreignTextKey = `${LocalStorageKeys.TEXT_DRAFT}convo-2`;
    localStorage.setItem(pendingTextKey, encodeBase64('submitted text'));
    localStorage.setItem(foreignTextKey, encodeBase64('their text'));
    act(() => rerender({ isSubmitting: false }));
    act(() => result.current.consumeDraft());
    expect(clearAllDrafts).toHaveBeenLastCalledWith(Constants.PENDING_CONVO);
    expect(localStorage.getItem(pendingTextKey)).toBeNull();
    expect(getFilesDraft(Constants.PENDING_CONVO).fileIds).toEqual([]);
    expect(localStorage.getItem(foreignTextKey)).toBe(encodeBase64('their text'));
    expect(getFilesDraft('convo-2').fileIds).toEqual(['theirs']);
    unmount();
    (clearAllDrafts as jest.Mock).mockReset();
  });

  it.each([false, true])(
    'bounds blocked destination renders and recovers after ownership release (unstable setter: %s)',
    (unstable) => {
      markTabLive('blocking-owner');
      const textAreaRef = makeTextAreaRef('');
      const cachedFile = { file_id: 'queued-file', bytes: 3, filename: 'queued.txt' };
      (useGetFiles as jest.Mock).mockReturnValue({ data: [cachedFile] });
      let renders = 0;
      let writes = 0;
      const { result, rerender, unmount } = renderHook(
        ({ isSubmitting }: { isSubmitting: boolean }) => {
          if (++renders > 40) throw new Error('unbounded draft recovery');
          const [files, updateFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
          const stableSetter = React.useCallback(
            (update: React.SetStateAction<Map<string, ExtendedFile>>) => {
              writes++;
              updateFiles(update);
            },
            [],
          );
          const setFiles = unstable
            ? (update: React.SetStateAction<Map<string, ExtendedFile>>) => stableSetter(update)
            : stableSetter;
          useAutoSave({
            conversationId: 'blocked-destination',
            isSubmitting,
            textAreaRef,
            files,
            setFiles,
          });
          return files;
        },
        { initialProps: { isSubmitting: true } },
      );
      setFilesDraft(Constants.PENDING_CONVO, { fileIds: ['queued-file'], pendingPastes: {} });
      setFilesDraft('blocked-destination', {
        fileIds: ['foreign-file'],
        pendingPastes: {},
        tabId: 'blocking-owner',
      });
      const foreign = getFilesDraft('blocked-destination');
      act(() => rerender({ isSubmitting: false }));
      expect(result.current.has('queued-file')).toBe(true);
      const writesAfterBlock = writes;
      for (let i = 0; i < 3; i++) act(() => rerender({ isSubmitting: false }));
      expect(writes - writesAfterBlock).toBeLessThan(8);
      expect(getFilesDraft('blocked-destination')).toEqual(foreign);
      expect(getFilesDraft(Constants.PENDING_CONVO).fileIds).toEqual(['queued-file']);
      markTabGone('blocking-owner');
      act(() =>
        window.dispatchEvent(
          new StorageEvent('storage', { key: 'librechat-live-tab:blocking-owner' }),
        ),
      );
      expect(getFilesDraft(Constants.PENDING_CONVO).fileIds).toEqual([]);
      expect(getFilesDraft('blocked-destination').fileIds).toEqual(['queued-file']);
      const writesAfterMigration = writes;
      (useGetFiles as jest.Mock).mockReturnValue({ data: [{ ...cachedFile }] });
      act(() => rerender({ isSubmitting: false }));
      expect(writes - writesAfterMigration).toBeLessThan(5);
      expect(renders).toBeLessThan(35);
      unmount();
    },
  );

  it('keeps autosaving to the pending key while the destination is owned by another live tab', () => {
    jest.useFakeTimers();
    markTabLive('other-tab');
    const savedDrafts = new Map<string, string>();
    mockGetDraft.mockImplementation((id: string) => savedDrafts.get(id) ?? '');
    mockSetDraft.mockImplementation(({ id, value }: { id: string; value?: string }) => {
      if (value != null && value.length > 1) {
        savedDrafts.set(id, value);
      }
    });
    const textAreaRef = makeTextAreaRef('queued draft');
    const { rerender, unmount } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          isSubmitting,
          conversationId: 'convo-2',
          textAreaRef,
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { isSubmitting: true } },
    );

    setFilesDraft(Constants.PENDING_CONVO, {
      fileIds: ['queued-file'],
      pendingPastes: {},
    });
    setFilesDraft('convo-2', {
      fileIds: ['other-tab-file'],
      pendingPastes: {},
      tabId: 'other-tab',
    });

    act(() => {
      rerender({ isSubmitting: false });
    });

    const inputListeners = (textAreaRef.current!.addEventListener as jest.Mock).mock.calls.filter(
      ([event]) => event === 'input',
    );
    const inputListener = inputListeners[inputListeners.length - 1][1] as (event: unknown) => void;
    textAreaRef.current!.value = 'later edit';
    act(() => {
      inputListener({ target: { value: 'later edit' } });
      jest.advanceTimersByTime(50);
    });

    expect(savedDrafts.get(Constants.PENDING_CONVO)).toBe('later edit');

    unmount();
    mockSetValue.mockClear();
    renderHook(() =>
      useAutoSave({
        isSubmitting: false,
        conversationId: 'convo-2',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );
    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'later edit');
    jest.useRealTimers();
  });

  it('leaves an ordinary conversation on its own key when the pending draft is empty', () => {
    /** Mounting straight onto a conversation reports no previous key, and treating that alone as
     * the awaited pending transition ran the migration on every such load: the conversation was
     * put on the pending key and a just-sent attachment came back into the composer. A reload with
     * real queued work still has to be recognised, so the pending record has to hold something. */
    mockGetDraft.mockImplementation((id: string) =>
      id === 'convo-9' ? 'text that belongs to convo-9' : '',
    );

    renderHook(() =>
      useAutoSave({
        isSubmitting: false,
        conversationId: 'convo-9',
        textAreaRef: makeTextAreaRef(),
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    expect(mockSetValue).toHaveBeenLastCalledWith('text', 'text that belongs to convo-9');
  });
  it('keeps live attachments when both pending and destination drafts belong to other tabs', () => {
    markTabLive('pending-owner');
    markTabLive('destination-owner');
    setFilesDraft(Constants.PENDING_CONVO, {
      fileIds: ['pending-tab-file'],
      pendingPastes: {},
      tabId: 'pending-owner',
    });
    setFilesDraft('conversation-foreign', {
      fileIds: ['destination-tab-file'],
      pendingPastes: {},
      tabId: 'destination-owner',
    });

    const files = new Map([
      ['queued-file', { file_id: 'queued-file', progress: 1, size: 1, attached: true }],
    ]);
    const setFiles = jest.fn();
    const { rerender } = renderHook(
      ({ isSubmitting }: { isSubmitting: boolean }) =>
        useAutoSave({
          conversationId: 'conversation-foreign',
          isSubmitting,
          textAreaRef: makeTextAreaRef(),
          files,
          setFiles,
        }),
      { initialProps: { isSubmitting: true } },
    );

    act(() => {
      rerender({ isSubmitting: false });
    });

    const updates = setFiles.mock.calls.map(([update]) =>
      typeof update === 'function' ? update(new Map()) : update,
    );
    expect(updates.some((update) => update.has('queued-file'))).toBe(true);
  });

  it('does not migrate blocked pending drafts to an unrelated conversation', () => {
    const pendingTextKey = `${LocalStorageKeys.TEXT_DRAFT}${Constants.PENDING_CONVO}`;
    localStorage.setItem(pendingTextKey, encodeBase64('draft for conversation C'));
    markTabLive('other-tab');
    (hasInFlightUpload as jest.Mock).mockReturnValue(true);
    setFilesDraft(Constants.PENDING_CONVO, {
      fileIds: ['pending-file'],
      pendingPastes: {
        'pending-file': { text: 'pending paste', selectionStart: 0 },
      },
    });
    setFilesDraft('conversation-c', {
      fileIds: ['other-tab-file'],
      pendingPastes: {},
      tabId: 'other-tab',
    });

    const { rerender } = renderHook(
      ({ conversationId, isSubmitting }: { conversationId: string; isSubmitting: boolean }) =>
        useAutoSave({
          conversationId,
          isSubmitting,
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      {
        initialProps: {
          conversationId: 'conversation-c',
          isSubmitting: true,
        },
      },
    );

    act(() => {
      rerender({ conversationId: 'conversation-c', isSubmitting: false });
    });
    act(() => {
      rerender({ conversationId: 'conversation-d', isSubmitting: false });
    });

    expect(localStorage.getItem(pendingTextKey)).toBe(encodeBase64('draft for conversation C'));
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}conversation-d`)).toBeNull();
    expect(getFilesDraft(Constants.PENDING_CONVO).pendingPastes['pending-file']?.text).toBe(
      'pending paste',
    );
    expect(getFilesDraft('conversation-d')).toEqual({ fileIds: [], pendingPastes: {} });
    markTabGone('other-tab');
    act(() => {
      rerender({ conversationId: 'conversation-c', isSubmitting: false });
    });

    expect(localStorage.getItem(pendingTextKey)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}conversation-c`)).toBe(
      encodeBase64('draft for conversation C'),
    );
    expect(getFilesDraft('conversation-c').pendingPastes['pending-file']?.text).toBe(
      'pending paste',
    );
  });
  it('restores a files draft whose owning tab has closed', () => {
    /** A closed tab's id can never be presented again, so without reclaiming it the draft and
     * the text saved beside it would stay unreachable for the rest of the profile's life. */
    markTabLive('other-tab');
    setFilesDraft('convo-2', {
      fileIds: ['closed-tab-file'],
      pendingPastes: {},
      tabId: 'other-tab',
    });
    markTabGone('other-tab');
    mockGetDraft.mockImplementation((id: string) => (id === 'convo-2' ? 'closed tab text' : ''));
    (useGetFiles as jest.Mock).mockReturnValue({
      data: [{ ...persistedRecord, file_id: 'closed-tab-file' }],
    });

    const { rerender } = renderHook(
      ({ conversationId }: { conversationId: string }) =>
        useAutoSave({
          conversationId,
          textAreaRef: makeTextAreaRef(),
          files: new Map(),
          setFiles: jest.fn(),
        }),
      { initialProps: { conversationId: 'convo-1' } },
    );

    act(() => {
      rerender({ conversationId: 'convo-2' });
    });

    expect(mockSetValue).toHaveBeenCalledWith('text', 'closed tab text');
  });
});

describe('useAutoSave — exact text across navigation', () => {
  const draftStorage = jest.requireActual<typeof import('~/utils/drafts')>('~/utils/drafts');

  beforeEach(() => {
    mockGetDraft.mockImplementation(draftStorage.getDraft);
    mockSetDraft.mockImplementation(draftStorage.setDraft);
    (clearDraft as jest.Mock).mockImplementation(draftStorage.clearDraft);
  });

  afterEach(() => {
    mockGetDraft.mockReset();
    mockSetDraft.mockReset();
    (clearDraft as jest.Mock).mockReset();
  });

  it.each(['x', '字', ' ', '\n', 'first line\nsecond line'])(
    'restores %j after switching through an empty conversation and new chat',
    (value) => {
      const textarea = document.createElement('textarea');
      const textAreaRef = { current: textarea };
      const files = new Map<string, never>();
      const setFiles = jest.fn();
      mockSetValue.mockImplementation((_name: string, text: string) => {
        textarea.value = text;
      });
      const { rerender } = renderHook(
        ({ conversationId }: { conversationId: string }) =>
          useAutoSave({ conversationId, textAreaRef, files, setFiles }),
        { initialProps: { conversationId: 'convo-exact' } },
      );
      textarea.value = value;
      act(() => rerender({ conversationId: 'convo-empty' }));
      expect(textarea.value).toBe('');
      expect(draftStorage.getDraft('convo-exact')).toBe(value);
      act(() => rerender({ conversationId: String(Constants.NEW_CONVO) }));
      expect(textarea.value).toBe('');
      act(() => rerender({ conversationId: 'convo-exact' }));
      expect(textarea.value).toBe(value);
      textarea.value = '';
      act(() => rerender({ conversationId: 'convo-empty' }));
      act(() => rerender({ conversationId: 'convo-exact' }));
      expect(textarea.value).toBe('');
      mockSetValue.mockReset();
    },
  );
});

describe('useAutoSave composer registration', () => {
  it('keeps the composer claimed for passive effects of the commit that re-registers it', () => {
    window.history.replaceState({}, '', '/c/registered-owner');
    const textAreaRef = makeTextAreaRef();
    const reads: boolean[] = [];
    let owner: CapturedComposerDraft | null = null;
    /** Reads ownership the way an upload's cleanup effect does: from a child, in the commit that
     * moves the composer onto the pending key. */
    const Reader = ({ isSubmitting }: { isSubmitting: boolean }) => {
      React.useEffect(() => {
        if (owner) reads.push(owner());
      }, [isSubmitting]);
      return null;
    };
    const Composer = ({ isSubmitting }: { isSubmitting: boolean }) => {
      const [files, setFiles] = React.useState<Map<string, ExtendedFile>>(new Map());
      useAutoSave({
        index: 52,
        conversationId: 'registered-owner',
        isSubmitting,
        textAreaRef,
        files,
        setFiles,
      });
      return React.createElement(Reader, { isSubmitting });
    };
    const { rerender, unmount } = render(React.createElement(Composer, { isSubmitting: false }));
    owner = captureComposerDraft(52, 'registered-owner');
    expect(owner()).toBe(true);
    rerender(React.createElement(Composer, { isSubmitting: true }));
    rerender(React.createElement(Composer, { isSubmitting: false }));
    expect(reads).toEqual([true, true]);
    expect(owner()).toBe(true);
    unmount();
    window.history.replaceState({}, '', '/');
  });

  it('does not flush pending typed text on unmount or pagehide after the auth generation advances', () => {
    jest.useFakeTimers();
    const textarea = document.createElement('textarea');
    const textAreaRef = { current: textarea };
    const { unmount } = renderHook(() =>
      useAutoSave({
        index: 0,
        conversationId: 'convo-session-end',
        textAreaRef,
        files: new Map(),
        setFiles: jest.fn(),
      }),
    );

    (setDraft as jest.Mock).mockClear();
    textarea.value = 'typed right before session end';
    textarea.dispatchEvent(new Event('input'));

    request.advanceAuthGeneration();
    window.dispatchEvent(new Event('pagehide'));
    unmount();
    jest.runAllTimers();

    expect(setDraft).not.toHaveBeenCalled();
    jest.useRealTimers();
  });
});

describe('useAutoSave — what a reload brings back', () => {
  const uploaded = { file_id: 'uploaded', progress: 1 } as ExtendedFile;
  const files = new Map([['uploaded', uploaded]]);
  const setup = () =>
    renderHook(() =>
      useAutoSave({
        conversationId: 'convo-stored',
        textAreaRef: makeTextAreaRef(),
        files,
        setFiles: jest.fn(),
      }),
    ).result.current.isStored;

  afterEach(() => {
    mockSaveDrafts.current = true;
  });

  it('counts the words and files the saved draft holds, and no others', () => {
    const isStored = setup();
    mockGetDraft.mockReturnValue('words');
    expect(isStored('words', files)).toEqual({ text: true, files: true });
    expect(isStored('words and more', files).text).toBe(false);
    const running = { file_id: 'running', progress: 0.5 } as ExtendedFile;
    expect(isStored('words', new Map([['running', running]])).files).toBe(false);
  });

  it('counts nothing while drafts are not saved', () => {
    mockSaveDrafts.current = false;
    const isStored = setup();
    mockGetDraft.mockReturnValue('words');
    expect(isStored('words', files)).toEqual({ text: false, files: false });
  });
});
