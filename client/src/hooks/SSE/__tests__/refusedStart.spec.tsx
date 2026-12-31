import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { ResumableRun } from '@librechat/chat';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  Constants,
  ErrorTypes,
  QueryKeys,
  dataService,
  LocalStorageKeys,
  TERMS_NOT_ACCEPTED_CODE,
} from 'librechat-data-provider';
import {
  heldSendFamily,
  StreamHostProvider,
  returnedDraftFamily,
  getReasoningStateKey,
  queuedMessagesByConvoId,
  pendingQuotesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { EventServices, StreamHost } from '@librechat/chat/react';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { ResumableSteers } from '@librechat/chat';
import type { ExtendedFile } from '~/common';
import type { SteerState } from '../steer';
import {
  getDraft,
  encodeBase64,
  getFilesDraft,
  persistParkedDraft,
  clearComposerDrafts,
} from '~/utils';
import useComposerRestore from '~/hooks/Input/useComposerRestore';
import useReturnedDraft from '~/hooks/Input/useReturnedDraft';
import { STORAGE_OWNER_KEY } from '~/utils/storageOwner';
import { useAutoSave } from '~/hooks/Input/useAutoSave';
import { persistReturnedDraft } from '../services';
import useResumableEvents from '../events';
import useResumableSteers from '../steers';

let mockForm: ReturnType<typeof useForm<{ text: string }>>;
let mockIsTemporary = false;
const NEW_CHAT: string = Constants.NEW_CONVO;

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getProjectById: jest.fn(() => Promise.reject({ response: { status: 404 } })),
    },
  };
});

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useSetRecoilState: () => jest.fn(),
}));
jest.mock('~/store', () => ({ ephemeralAgentByConvoId: (id: string) => id }));
jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({ saveDrafts: true, isTemporary: mockIsTemporary }),
}));
jest.mock('~/Providers', () => ({ useChatFormContext: () => mockForm }));
jest.mock('~/data-provider', () => ({
  useGetFiles: () => ({
    data: [
      {
        file_id: 'file-1',
        filename: 'brief.pdf',
        filepath: '/uploads/brief.pdf',
        type: 'application/pdf',
        bytes: 42,
      },
    ],
  }),
}));
jest.mock('~/hooks/Files/useFileHandling', () => ({ hasInFlightUpload: () => false }));

const services = (): EventServices =>
  ({
    conversations: {
      upsert: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
      listEntry: (c) => c,
      getTitle: () => ({ title: 'New Chat' }),
      commitReply: jest.fn(),
    },
    titles: {
      queue: jest.fn(),
      markProcessed: jest.fn(),
      setDocumentTitle: jest.fn(),
    },
    drafts: {
      save: jest.fn(),
      getId: (_index, id) => id ?? NEW_CHAT,
      adopt: jest.fn(),
      returnDraft: (conversationId, index, draft, options) => {
        if (options?.isTemporary === true || (index === 0 && mockIsTemporary)) {
          return;
        }
        persistReturnedDraft(conversationId, index, draft);
      },
      parkDraft: (conversationId, index, row, options) => {
        if (options?.isTemporary === true || index !== 0 || mockIsTemporary) {
          return;
        }
        persistParkedDraft(conversationId || NEW_CHAT, row);
      },
    },
    navigation: {
      pathname: '/c/new',
      conversationId: NEW_CHAT,
      navigate: jest.fn(),
      shows: () => true,
    },
    focus: {
      announce: jest.fn(),
      showRegenerated: jest.fn(),
      focusComposer: jest.fn(),
      scrollToEnd: jest.fn(),
    },
    templates: {
      apply: jest.fn(),
      reconcileFailedCode: jest.fn(),
    },
    files: {
      onAttachment: jest.fn(),
    },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  }) as unknown as EventServices;

const host = { useEventServices: () => services() } as unknown as StreamHost;

const buildSubmission = (conversationId: string, overrides?: Partial<TSubmission>): TSubmission =>
  ({
    messages: [],
    conversation: { conversationId, chatProjectId: 'proj-gone' },
    userMessage: {
      messageId: 'u-1',
      conversationId,
      isCreatedByUser: true,
      text: 'First project message',
      files: [
        {
          file_id: 'file-1',
          filename: 'brief.pdf',
          filepath: '/uploads/brief.pdf',
          type: 'application/pdf',
        },
      ],
      quotes: ['quoted excerpt'],
      reasoningOverride: 'high',
    },
    initialResponse: {
      messageId: 'u-1_',
      parentMessageId: 'u-1',
      conversationId,
      isCreatedByUser: false,
      text: '',
    },
    manualSkills: ['skill-a'],
    ...overrides,
  }) as unknown as TSubmission;

describe('pre-start refusal recovery in main chat', () => {
  beforeEach(() => {
    mockIsTemporary = false;
    localStorage.clear();
    sessionStorage.clear();
  });

  it('returns text, attachments, skills, quotes, keeps text typed meanwhile, survives reload, and stays scoped to its chat', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createStore();
    const run = new ResumableRun();
    let triggerFailure!: (
      submission: TSubmission,
      errorData: unknown,
      startError?: { response?: { status?: number; data?: unknown }; code?: string },
    ) => void;
    let setSubmitting!: (next: boolean) => void;
    let currentMessages: TMessage[] = [];
    let currentFiles = new Map<string, ExtendedFile>();

    function Harness({ conversationId }: { conversationId: string }) {
      const [isSubmitting, _setSubmitting] = useState(false);
      setSubmitting = _setSubmitting;
      const methods = useForm<{ text: string }>({ defaultValues: { text: '' } });
      mockForm = methods;
      const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
      const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
      currentFiles = files;

      const { events } = useResumableEvents({
        run,
        runIndex: 0,
        isAddedRequest: false,
        chatHelpers: {
          setMessages: (next) => {
            currentMessages = next;
          },
          getMessages: () => currentMessages,
          setConversation: jest.fn(),
          setIsSubmitting: _setSubmitting,
          newConversation: jest.fn(),
        },
      });
      triggerFailure = (submission, errorData, startError) =>
        events.showStartFailure(submission, errorData, undefined, startError);

      const { settleText } = useAutoSave({
        conversationId,
        isSubmitting,
        textAreaRef,
        files,
        setFiles,
      });
      const { editToComposer, canRestoreToComposer } = useComposerRestore({
        files,
        methods,
        setFiles,
        textAreaRef,
        conversationId,
        answerModeActive: false,
      });
      useReturnedDraft({
        index: 0,
        methods,
        textAreaRef,
        isSubmitting,
        editToComposer,
        canRestoreToComposer,
        settleText,
        conversationId,
      });
      const { ref, ...field } = methods.register('text');
      return (
        <textarea
          {...field}
          aria-label="Message"
          ref={(el) => {
            ref(el);
            textAreaRef.current = el;
          }}
        />
      );
    }

    const wrap = (conversationId = NEW_CHAT, jotai = store) => (
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotai}>
          <StreamHostProvider host={host}>
            <Harness conversationId={conversationId} />
          </StreamHostProvider>
        </JotaiProvider>
      </QueryClientProvider>
    );

    const { rerender, unmount } = render(wrap(NEW_CHAT));
    const box = screen.getByRole('textbox');

    act(() => {
      setSubmitting(true);
    });
    fireEvent.change(box, { target: { value: 'and one more note' } });
    fireEvent.input(box, { target: { value: 'and one more note' } });

    const submission = buildSubmission(NEW_CHAT);
    act(() => {
      const data = { error: 'Conversation context unavailable' };
      triggerFailure(submission, data, { response: { status: 404, data } });
    });

    expect(store.get(heldSendFamily(getReasoningStateKey(NEW_CHAT, 0)))).toEqual(
      expect.objectContaining({
        error: 'Project not found',
        plain: true,
        retry: { kind: 'send' },
        failedTurn: submission.userMessage,
      }),
    );
    expect(queryClient.getQueryData([QueryKeys.messages, NEW_CHAT])).toEqual([]);
    expect(box).toHaveValue('First project message\n\nand one more note');
    expect(Array.from(currentFiles.keys())).toEqual(['file-1']);
    expect(store.get(pendingQuotesByConvoId(NEW_CHAT))).toEqual(['quoted excerpt']);
    expect(store.get(pendingManualSkillsByConvoId(NEW_CHAT))).toEqual(['skill-a']);
    expect(store.get(pendingReasoningOverrideFamily(getReasoningStateKey(NEW_CHAT, 0)))).toBe(
      'high',
    );
    expect(getDraft(NEW_CHAT)).toBe('First project message\n\nand one more note');
    expect(getFilesDraft(NEW_CHAT).fileIds).toContain('file-1');

    // Switching to another chat must never show the refused draft there
    rerender(wrap('other-convo'));
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(getDraft('other-convo')).toBe('');
    expect(store.get(pendingQuotesByConvoId('other-convo'))).toEqual([]);
    expect(store.get(pendingManualSkillsByConvoId('other-convo'))).toEqual([]);

    // Full page reload (fresh Jotai store) keeps text, attachment, quotes, skills, and reasoning
    unmount();
    const reloadedStore = createStore();
    const { unmount: unmountReloaded } = render(wrap(NEW_CHAT, reloadedStore));
    expect(screen.getByRole('textbox')).toHaveValue('First project message\n\nand one more note');
    expect(Array.from(currentFiles.keys())).toEqual(['file-1']);
    expect(reloadedStore.get(pendingQuotesByConvoId(NEW_CHAT))).toEqual(['quoted excerpt']);
    expect(reloadedStore.get(pendingManualSkillsByConvoId(NEW_CHAT))).toEqual(['skill-a']);
    expect(
      reloadedStore.get(pendingReasoningOverrideFamily(getReasoningStateKey(NEW_CHAT, 0))),
    ).toBe('high');

    // Terminal cleanup of another turn (e.g. regeneration) must not erase unsent returned context
    act(() => clearComposerDrafts(0, NEW_CHAT, { includeNewChatDraft: true }));
    expect(sessionStorage.getItem(`librechat-composer-context:${NEW_CHAT}`)).not.toBeNull();

    // Clearing all returned selections and then adding a replacement keeps persisting across reload
    act(() => {
      reloadedStore.set(pendingQuotesByConvoId(NEW_CHAT), []);
      reloadedStore.set(pendingManualSkillsByConvoId(NEW_CHAT), []);
      reloadedStore.set(
        pendingReasoningOverrideFamily(getReasoningStateKey(NEW_CHAT, 0)),
        undefined,
      );
    });
    expect(sessionStorage.getItem(`librechat-composer-context:${NEW_CHAT}`)).toBeNull();
    act(() => {
      reloadedStore.set(pendingQuotesByConvoId(NEW_CHAT), ['replacement quote']);
    });
    expect(sessionStorage.getItem(`librechat-composer-context:${NEW_CHAT}`)).toContain(
      'replacement quote',
    );

    // Sending (which drains quotes/skills/reasoning as submitting starts) clears persisted context
    // so an ambiguous 500 or reload during the run never brings the sent context back
    act(() => {
      reloadedStore.set(pendingQuotesByConvoId(NEW_CHAT), []);
      reloadedStore.set(pendingManualSkillsByConvoId(NEW_CHAT), []);
      reloadedStore.set(
        pendingReasoningOverrideFamily(getReasoningStateKey(NEW_CHAT, 0)),
        undefined,
      );
      setSubmitting(true);
    });
    act(() => setSubmitting(false));
    expect(reloadedStore.get(pendingQuotesByConvoId(NEW_CHAT))).toEqual([]);
    expect(reloadedStore.get(pendingManualSkillsByConvoId(NEW_CHAT))).toEqual([]);
    expect(sessionStorage.getItem(`librechat-composer-context:${NEW_CHAT}`)).toBeNull();

    // Switching accounts in another tab before reload drops persisted context for the new account
    act(() => {
      const data = { error: 'Conversation context unavailable' };
      triggerFailure(submission, data, { response: { status: 404, data } });
    });
    unmountReloaded();
    localStorage.setItem(STORAGE_OWNER_KEY, 'user-b');
    const accountBStore = createStore();
    render(wrap(NEW_CHAT, accountBStore));
    expect(accountBStore.get(pendingQuotesByConvoId(NEW_CHAT))).toEqual([]);
    expect(accountBStore.get(pendingManualSkillsByConvoId(NEW_CHAT))).toEqual([]);
    expect(
      accountBStore.get(pendingReasoningOverrideFamily(getReasoningStateKey(NEW_CHAT, 0))),
    ).toBeUndefined();
  });

  it('keeps temporary-chat text out of storage and leaves another live tab draft untouched', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createStore();
    const run = new ResumableRun();
    let triggerFailure!: (
      submission: TSubmission,
      errorData: unknown,
      startError?: { response?: { status?: number; data?: unknown } },
    ) => void;
    let setSubmitting!: (next: boolean) => void;

    function Harness({ conversationId = NEW_CHAT }: { conversationId?: string }) {
      const [isSubmitting, _setSubmitting] = useState(false);
      setSubmitting = _setSubmitting;
      const methods = useForm<{ text: string }>({ defaultValues: { text: '' } });
      mockForm = methods;
      const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
      const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
      const { events } = useResumableEvents({
        run,
        runIndex: 0,
        isAddedRequest: false,
        chatHelpers: {
          setMessages: jest.fn(),
          getMessages: () => [],
          setConversation: jest.fn(),
          setIsSubmitting: _setSubmitting,
          newConversation: jest.fn(),
        },
      });
      triggerFailure = (submission, errorData, startError) =>
        events.showStartFailure(submission, errorData, undefined, startError);
      const { settleText } = useAutoSave({
        conversationId,
        isSubmitting,
        textAreaRef,
        files,
        setFiles,
      });
      const { editToComposer, canRestoreToComposer } = useComposerRestore({
        files,
        methods,
        setFiles,
        textAreaRef,
        conversationId,
        answerModeActive: false,
      });
      useReturnedDraft({
        index: 0,
        methods,
        textAreaRef,
        isSubmitting,
        editToComposer,
        canRestoreToComposer,
        settleText,
        conversationId,
      });
      const { ref, ...field } = methods.register('text');
      return (
        <textarea
          {...field}
          aria-label="Message"
          ref={(el) => {
            ref(el);
            textAreaRef.current = el;
          }}
        />
      );
    }

    const view = (conversationId = NEW_CHAT) => (
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={store}>
          <StreamHostProvider host={host}>
            <Harness conversationId={conversationId} />
          </StreamHostProvider>
        </JotaiProvider>
      </QueryClientProvider>
    );

    // 1. Temporary chat keeps both refused and typed-meanwhile words in memory, never in storage
    mockIsTemporary = true;
    const { rerender, unmount } = render(view('temp-a'));
    const tempBox = screen.getByRole('textbox');
    act(() => setSubmitting(true));
    fireEvent.change(tempBox, { target: { value: 'secret note' } });
    fireEvent.input(tempBox, { target: { value: 'secret note' } });
    act(() => {
      const data = { error: 'Conversation context unavailable' };
      triggerFailure(buildSubmission('temp-a', { isTemporary: true }), data, {
        response: { status: 404, data },
      });
    });
    expect(tempBox).toHaveValue('First project message\n\nsecret note');
    expect(getDraft('temp-a')).toBe('');
    expect(getDraft(Constants.PENDING_CONVO)).toBe('');
    expect(getFilesDraft(Constants.PENDING_CONVO).fileIds).toEqual([]);
    expect(sessionStorage.getItem('librechat-composer-context:temp-a')).toBeNull();

    // Switching directly from a running temporary chat A to an idle temporary chat B must clear A's words
    act(() => setSubmitting(true));
    fireEvent.change(tempBox, { target: { value: 'temp A draft' } });
    fireEvent.input(tempBox, { target: { value: 'temp A draft' } });
    act(() => {
      setSubmitting(false);
      rerender(view('temp-b'));
    });
    expect(tempBox).toHaveValue('');
    unmount();

    // 2. Another live tab's text-only /c/new draft is neither overwritten nor glued onto ours
    mockIsTemporary = false;
    localStorage.clear();
    localStorage.setItem('librechat-live-tab:other-tab', JSON.stringify({ seenAt: Date.now() }));
    localStorage.setItem(
      `${LocalStorageKeys.FILES_DRAFT}${NEW_CHAT}`,
      JSON.stringify({ fileIds: [], tabId: 'other-tab' }),
    );
    localStorage.setItem(
      `${LocalStorageKeys.TEXT_DRAFT}${NEW_CHAT}`,
      encodeBase64('other tab draft'),
    );
    render(view());
    act(() => setSubmitting(true));
    act(() => {
      const data = { error: 'Conversation context unavailable' };
      triggerFailure(buildSubmission(NEW_CHAT), data, { response: { status: 404, data } });
    });
    expect(screen.getByRole('textbox')).toHaveValue('First project message');
    expect(getDraft(NEW_CHAT)).toBe('other tab draft');
  });

  function startFailure(isAddedRequest = false) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createStore();
    const run = new ResumableRun();
    const setMessages = jest.fn();
    let triggerFailure!: (
      submission: TSubmission,
      errorData: unknown,
      startError?: { code?: string; response?: { status?: number; data?: unknown } },
      options?: { hadNetworkRetry?: boolean; interrupted?: boolean },
    ) => void;

    function Harness() {
      const { events } = useResumableEvents({
        run,
        runIndex: isAddedRequest ? 1 : 0,
        isAddedRequest,
        chatHelpers: {
          setMessages,
          getMessages: () => [],
          setConversation: jest.fn(),
          setIsSubmitting: jest.fn(),
          newConversation: jest.fn(),
        },
      });
      triggerFailure = (submission, errorData, startError, options) =>
        events.showStartFailure(submission, errorData, undefined, startError, options);
      return null;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={store}>
          <StreamHostProvider host={host}>
            <Harness />
          </StreamHostProvider>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    return { store, queryClient, setMessages, triggerFailure };
  }

  it.each([
    ['send', 'open', false, 'send', true],
    ['send', 'open', true, null, false],
    ['send', 'left', false, 'send', true],
    ['send', 'left', true, null, false],
    ['edit', 'open', false, 'edit', false],
    ['edit', 'open', true, null, false],
    ['edit', 'left', false, null, false],
    ['regenerate', 'open', false, 'regenerate', false],
    ['regenerate', 'open', true, null, false],
    ['regenerate', 'left', false, null, false],
    ['area', 'open', false, 'area', false],
    ['area', 'open', true, null, false],
    ['area', 'left', false, null, false],
    ['queued', 'open', false, null, false],
    ['queued', 'left', false, null, false],
    ['added', 'open', false, null, false],
    ['added', 'left', false, null, false],
    ['continued', 'open', false, null, false],
    ['continued', 'left', false, null, false],
    ['compact', 'open', false, null, false],
    ['compact-plugin', 'open', false, null, false],
  ] as const)(
    'handles refused %s when chat is %s (uncertain: %s)',
    (kind, where, uncertain, expectedHeld, expectedDraft) => {
      const isAdded = kind === 'added';
      const { store, queryClient, setMessages, triggerFailure } = startFailure(isAdded);
      const id = 'convo-saved';
      queryClient.setQueryData([QueryKeys.messages, id], []);
      const turn = buildSubmission(id);
      if (kind === 'edit') turn.editOf = 'previous';
      if (kind === 'regenerate') turn.isRegenerate = true;
      if (kind === 'area') {
        turn.userMessage.imageEdit = {
          file_id: 'picture',
          shapes: [{ type: 'rect', x: 0, y: 0, width: 0.5, height: 0.5 }],
        };
      }
      if (kind === 'queued') {
        turn.queuedMessageOrigin = { item: { id: 'q-1', text: 'queued', createdAt: 1 } } as never;
      }
      if (kind === 'continued') turn.isContinued = true;
      if (kind === 'compact' || kind === 'compact-plugin') {
        turn.isRegenerate = true;
        turn.compact = true;
      }
      const data =
        kind === 'compact-plugin'
          ? { code: ErrorTypes.PLUGIN_REFUSED, plugin: 'guard', reason: 'Blocked' }
          : { type: 'message_limit' };
      const status = kind === 'compact-plugin' ? 403 : 429;
      act(() =>
        triggerFailure(
          turn,
          data,
          { response: { status, data } },
          { interrupted: where === 'left', hadNetworkRetry: uncertain },
        ),
      );
      const key = getReasoningStateKey(id, isAdded ? 1 : 0);
      expect(store.get(heldSendFamily(key))?.retry.kind ?? null).toBe(expectedHeld);
      expect(store.get(returnedDraftFamily(key)) != null).toBe(expectedDraft);
      expect(getDraft(id)).toBe(expectedDraft ? 'First project message' : '');
      if (kind === 'compact' || kind === 'compact-plugin') {
        expect(setMessages).toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ error: true })]),
        );
      }
      if (kind === 'send' && where === 'left' && uncertain) {
        expect(queryClient.getQueryState([QueryKeys.messages, id])?.isInvalidated).toBe(true);
      }
    },
  );

  it('never returns a message as a draft for ambiguous, replaced, post-retry, or saved failures', () => {
    const { store, triggerFailure } = startFailure();
    const savedId = 'convo-saved';
    const submission = buildSubmission(savedId);

    const ambiguousCases: Array<
      [
        unknown,
        { code?: string; response?: { status?: number; data?: unknown } },
        { hadNetworkRetry?: boolean }?,
      ]
    > = [
      [
        undefined,
        Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }),
        { hadNetworkRetry: true },
      ],
      [
        { error: 'Internal server error' },
        { response: { status: 500, data: { error: 'Internal server error' } } },
      ],
      [{ code: 'RUN_REPLACED' }, { response: { status: 409, data: { code: 'RUN_REPLACED' } } }],
      [
        { type: 'concurrent' },
        { response: { status: 429, data: { type: 'concurrent' } } },
        { hadNetworkRetry: true },
      ],
      [
        { code: 'SERVER_NOT_READY' },
        { response: { status: 503, data: { code: 'SERVER_NOT_READY' } } },
      ],
      [
        { code: ErrorTypes.PLUGIN_REFUSED, plugin: 'check' },
        { response: { status: 403 } },
        { hadNetworkRetry: true },
      ],
      [{ error: 'Bad gateway' }, { response: { status: 502, data: { error: 'Bad gateway' } } }],
      [
        { error: 'Service unavailable' },
        { response: { status: 503, data: { error: 'Service unavailable' } } },
      ],
      [
        { error: 'Conversation context unavailable' },
        { response: { status: 404, data: { error: 'Conversation context unavailable' } } },
        { hadNetworkRetry: true },
      ],
      [
        [
          'event: message',
          'data: {"created":true,"message":{"messageId":"u-1"}}',
          '',
          'event: error',
          'data: {"error":true,"final":true,"text":"{\\"type\\":\\"message_limit\\"}","conversation":{"lastResponseAt":"2026-12-28T00:00:00.000Z"}}',
          '',
          '',
        ].join('\n'),
        { response: { status: 200 } },
      ],
    ];

    for (const [data, error, options] of ambiguousCases) {
      act(() => {
        triggerFailure(
          submission,
          data,
          error.response ? { ...error, response: { ...error.response, data } } : error,
          options,
        );
      });
      expect(store.get(heldSendFamily(getReasoningStateKey(savedId, 0)))).toBeNull();
      expect(store.get(returnedDraftFamily(getReasoningStateKey(savedId, 0)))).toBeNull();
      expect(getDraft(savedId)).toBe('');
    }
  });

  it('refreshes terms and project caches on interrupted refusals without disturbing the open chat', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData([QueryKeys.startupConfig], { interface: {} });
    queryClient.setQueryData([QueryKeys.userTerms], { termsAccepted: true });
    queryClient.setQueryData([QueryKeys.projects], [{ _id: 'proj-gone' }]);
    queryClient.setQueryData([QueryKeys.agent, 'agent-gone'], { id: 'agent-gone' });
    const store = createStore();
    const run = new ResumableRun();
    let triggerFailure!: (
      submission: TSubmission,
      errorData: unknown,
      startError?: { response?: { status?: number; data?: unknown } },
      options?: { interrupted?: boolean },
    ) => void;
    let currentMessages: TMessage[] = [];

    function Harness() {
      const methods = useForm<{ text: string }>({ defaultValues: { text: '' } });
      mockForm = methods;
      const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
      const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
      const { events } = useResumableEvents({
        run,
        runIndex: 0,
        isAddedRequest: false,
        chatHelpers: {
          setMessages: (next) => {
            currentMessages = next;
          },
          getMessages: () => currentMessages,
          setConversation: jest.fn(),
          setIsSubmitting: jest.fn(),
          newConversation: jest.fn(),
        },
      });
      triggerFailure = (submission, errorData, startError, options) =>
        events.showStartFailure(submission, errorData, undefined, startError, options);
      const { settleText } = useAutoSave({
        conversationId: 'other-convo',
        isSubmitting: false,
        textAreaRef,
        files,
        setFiles,
      });
      const { editToComposer, canRestoreToComposer } = useComposerRestore({
        files,
        methods,
        setFiles,
        textAreaRef,
        conversationId: 'other-convo',
        answerModeActive: false,
      });
      useReturnedDraft({
        index: 0,
        methods,
        textAreaRef,
        isSubmitting: false,
        editToComposer,
        canRestoreToComposer,
        settleText,
        conversationId: 'other-convo',
      });
      const { ref, ...field } = methods.register('text');
      return (
        <textarea
          {...field}
          aria-label="Message"
          ref={(el) => {
            ref(el);
            textAreaRef.current = el;
          }}
        />
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={store}>
          <StreamHostProvider host={host}>
            <Harness />
          </StreamHostProvider>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    const termsBody = { code: TERMS_NOT_ACCEPTED_CODE };
    act(() => {
      triggerFailure(
        buildSubmission('origin-terms'),
        termsBody,
        { response: { status: 403, data: termsBody } },
        { interrupted: true },
      );
    });

    expect(queryClient.getQueryState([QueryKeys.startupConfig])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState([QueryKeys.userTerms])?.isInvalidated).toBe(true);
    expect(store.get(heldSendFamily(getReasoningStateKey('origin-terms', 0)))).toEqual(
      expect.objectContaining({ plain: true, retry: { kind: 'send' } }),
    );

    const projectBody = { error: 'Conversation context unavailable' };
    (dataService.getProjectById as jest.Mock).mockRejectedValueOnce({ status: 404 });
    await act(async () => {
      triggerFailure(
        buildSubmission('origin-project'),
        projectBody,
        { response: { status: 404, data: projectBody } },
        { interrupted: true },
      );
      await Promise.resolve();
    });

    expect(queryClient.getQueryState([QueryKeys.projects])?.isInvalidated).toBe(true);
    await waitFor(() =>
      expect(queryClient.getQueryState([QueryKeys.project, 'proj-gone'])?.status).toBe('error'),
    );
    expect(store.get(heldSendFamily(getReasoningStateKey('origin-project', 0)))).toEqual(
      expect.objectContaining({ error: 'Project not found', plain: true, retry: { kind: 'send' } }),
    );

    const agentBody = { type: ErrorTypes.AGENT_NOT_FOUND };
    act(() => {
      triggerFailure(
        buildSubmission('origin-agent', {
          conversation: { conversationId: 'origin-agent', agent_id: 'agent-gone' },
        }),
        agentBody,
        { response: { status: 404, data: agentBody } },
        { interrupted: true },
      );
    });
    expect(queryClient.getQueryState([QueryKeys.agent, 'agent-gone'])?.isInvalidated).toBe(true);

    // The currently open chat receives neither an error card nor the interrupted text.
    expect(currentMessages).toEqual([]);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(getDraft('other-convo')).toBe('');
    expect(store.get(heldSendFamily(getReasoningStateKey('other-convo', 0)))).toBeNull();
    expect(getDraft('origin-terms')).toBe('First project message');
    expect(getDraft('origin-project')).toBe('First project message');
    expect(getDraft('origin-agent')).toBe('First project message');
  });

  it('restores a queued row in place with needsExplicitSend only when requested', () => {
    const store = createStore();
    const convoId = 'convo-queue';
    const before = { id: 'q-before', text: 'before', createdAt: 1 };
    const middle = { id: 'q-middle', text: 'middle', createdAt: 2 };
    const after = { id: 'q-after', text: 'after', createdAt: 3 };
    store.set(queuedMessagesByConvoId(convoId), [before, after]);
    let steers!: ResumableSteers;
    const noopState = {
      resolveSteerChip: jest.fn(),
      updateSteerChips: jest.fn(),
      seedSteerChips: jest.fn(),
      settleAppliedSteerParts: jest.fn(),
      convertSteersToQueued: jest.fn(),
      adoptPromotedSteers: jest.fn(),
      convertLocalSteersToQueued: jest.fn(),
    } as unknown as SteerState;
    function Harness() {
      steers = useResumableSteers(noopState);
      return null;
    }
    render(
      <JotaiProvider store={store}>
        <Harness />
      </JotaiProvider>,
    );
    const queued = buildSubmission(convoId, {
      queuedMessageOrigin: {
        item: { ...middle, heldByUser: true },
        beforeIds: ['q-before'],
        afterIds: ['q-after'],
      },
    });
    act(() => steers.restoreQueued(queued, undefined, undefined, { needsExplicitSend: true }));
    expect(store.get(queuedMessagesByConvoId(convoId))).toEqual([
      before,
      { ...middle, needsExplicitSend: true, deliveryUncertain: true, sentMessageIds: ['u-1'] },
      after,
    ]);

    store.set(queuedMessagesByConvoId(convoId), [before, after]);
    const plainQueued = buildSubmission(convoId, {
      queuedMessageOrigin: { item: middle, beforeIds: ['q-before'], afterIds: ['q-after'] },
    });
    act(() => steers.restoreQueued(plainQueued));
    expect(store.get(queuedMessagesByConvoId(convoId))).toEqual([before, middle, after]);
  });
});
