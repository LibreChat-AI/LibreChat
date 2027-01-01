import { RecoilRoot } from 'recoil';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useResumeOnLoad, pendingApprovalActionFamily } from '@librechat/chat/react';
import { QueryClient, QueryObserver, QueryClientProvider } from '@tanstack/react-query';
import { isSubmittingFamily, resetSubmitting, submissionByIndex } from '@librechat/chat/react';
import {
  request,
  Constants,
  QueryKeys,
  ContentTypes,
  RetentionMode,
} from 'librechat-data-provider';
import {
  Provider as JotaiProvider,
  createStore,
  useAtomValue,
  useSetAtom,
  getDefaultStore,
} from 'jotai';
import {
  revealedQueuedTurnFamily,
  pendingSteersByConvoId,
  activeGenerationCreatedAtByConvoId,
  submissionStartFamily,
} from '@librechat/chat/react';
import {
  settledQueuedTurnReceiptsByConvoId,
  queuedMessagesByConvoId,
  stopRequestedByConvoId,
  pendingRunEndByConvoId,
  detachedRunByConvoId,
  resetQueueFamilies,
} from '@librechat/chat/react';
import type { Agents, TMessage, TConversation, TSubmission } from 'librechat-data-provider';
import type { QueuedMessage, PendingSteer, DetachedRun } from '@librechat/chat';
import type { MutableSnapshot } from 'recoil';
import type { ReactNode } from 'react';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { siblingIdxFamily, siblingKey } from '~/components/Chat/Messages/Thread/state';
import { agentQueuedTurnsQueryKey } from '~/data-provider/SSE/queuedTurns';
import { usePaneConversation } from '~/routes/ChatSettings';
import { StreamHostTestProvider } from 'test/streamHost';
import { SteerHostTestProvider } from 'test/steerHost';
import { ChatHostTestProvider } from 'test/chatHost';
import store from '~/store';

const mockFetchHistory = jest.fn();
const mockUseStreamStatus = jest.fn();
const mockUseActiveJobs = jest.fn();
const mockUseAgentQueuedTurns = jest.fn();
const mockExtendActiveJobsGrace = jest.fn();
let mockStartupConfig: { interface?: { retentionMode?: RetentionMode } } | undefined;
let mockStartupConfigSettled = true;
let mockFileMap: Record<string, { llmDeliveryPath?: 'provider' | 'text' | 'none' }> = {};

jest.mock('~/Providers', () => ({
  useFileMapContext: () => mockFileMap,
}));

jest.mock('~/data-provider', () => ({
  fetchConversationMessages: (id: string) => mockFetchHistory(id),
  getStableMessages: jest.requireActual('~/data-provider/Messages/queries').getStableMessages,
  useStreamStatus: (conversationId: string | undefined, enabled: boolean) =>
    mockUseStreamStatus(conversationId, enabled),
  useActiveJobs: (enabled?: boolean, expectsSuccessor?: boolean) =>
    mockUseActiveJobs(enabled, expectsSuccessor),
  useAgentQueuedTurns: (conversationId: string, enabled: boolean) =>
    mockUseAgentQueuedTurns(conversationId, enabled),
  /** Real predicate and real window: admission semantics are the thing under
   *  test here, and a restated copy in a mock is exactly the drift sharing a
   *  function is meant to avoid. */
  isQueuedTurnSuccessorOwed: jest.requireActual('~/data-provider/SSE/queuedTurns')
    .isQueuedTurnSuccessorOwed,
  ACTIVE_JOBS_SUCCESSOR_GRACE_MS: jest.requireActual('~/data-provider/SSE/queries')
    .ACTIVE_JOBS_SUCCESSOR_GRACE_MS,
  extendActiveJobsGrace: () => mockExtendActiveJobsGrace(),
  streamStatusQueryKey: (conversationId: string) => ['streamStatus', conversationId],
}));

const CONVERSATION_ID = 'conv-current';
const STALE_CONVERSATION_ID = 'conv-stale';
const USER_MESSAGE_ID = 'user-message-1';
const RESPONSE_MESSAGE_ID = 'user-message-1_';

function buildConversation(conversationId = CONVERSATION_ID): TConversation {
  return {
    conversationId,
    endpoint: 'agents',
  } as TConversation;
}

function buildUserMessage(
  conversationId: string | null = CONVERSATION_ID,
  messageId = USER_MESSAGE_ID,
): TMessage {
  return {
    text: 'Hello',
    sender: 'User',
    messageId,
    conversationId,
    isCreatedByUser: true,
    parentMessageId: Constants.NO_PARENT,
  } as TMessage;
}

function buildSubmission(conversationId: string | null | undefined): TSubmission {
  return {
    messages: [],
    isTemporary: false,
    endpointOption: { endpoint: 'agents' },
    conversation: { conversationId },
    userMessage: buildUserMessage(null),
    initialResponse: {
      text: '',
      sender: 'Assistant',
      messageId: RESPONSE_MESSAGE_ID,
      conversationId,
      isCreatedByUser: false,
      parentMessageId: USER_MESSAGE_ID,
    } as TMessage,
  } as unknown as TSubmission;
}

/** What a rerender may change. */
type ResumeProps = { conversationId?: string; messagesLoaded?: boolean };

function renderUseResumeOnLoad({
  messages = [],
  getMessages: getMessagesOverride,
  submission = null,
  isSubmitting = false,
  attachedGenerationCreatedAt = null,
  conversationId = CONVERSATION_ID,
  messagesLoaded = true,
  onSubmission,
  siblingIndexParentId,
  onSiblingIndex,
  pendingSteers,
  onPendingSteers,
  onQueuedMessages,
  submissionStart,
  onSubmissionStart,
  detachedRun,
  seedJotai,
  seedQueryClient,
  fetchHistory,
}: {
  fetchHistory?: () => Promise<TMessage[]>;
  messages?: TMessage[];
  getMessages?: () => TMessage[] | undefined;
  submission?: TSubmission | null;
  isSubmitting?: boolean;
  attachedGenerationCreatedAt?: number | null;
  conversationId?: string;
  messagesLoaded?: boolean;
  onSubmission?: (submission: TSubmission | null) => void;
  siblingIndexParentId?: string;
  onSiblingIndex?: (siblingIndex: number) => void;
  pendingSteers?: PendingSteer[];
  onPendingSteers?: (steers: PendingSteer[]) => void;
  onQueuedMessages?: (queued: QueuedMessage[]) => void;
  submissionStart?: number;
  onSubmissionStart?: (submissionStart: number | null) => void;
  detachedRun?: DetachedRun;
  seedJotai?: (store: ReturnType<typeof createStore>) => void;
  seedQueryClient?: (client: QueryClient) => void;
}) {
  mockFetchHistory.mockImplementation(fetchHistory ?? (async () => messages));
  const getMessages = jest.fn(getMessagesOverride ?? (() => messages));
  const jotaiStore = createStore();
  if (submissionStart != null) {
    jotaiStore.set(submissionStartFamily(0), submissionStart);
  }
  if (detachedRun != null) {
    jotaiStore.set(detachedRunByConvoId(conversationId), detachedRun);
  }
  jotaiStore.set(activeGenerationCreatedAtByConvoId(conversationId), attachedGenerationCreatedAt);
  if (pendingSteers) {
    jotaiStore.set(pendingSteersByConvoId(conversationId), pendingSteers);
  }
  seedJotai?.(jotaiStore);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  seedQueryClient?.(queryClient);
  let setSubmissionState: ((submission: TSubmission | null) => void) | undefined;
  let setIsSubmittingState: ((value: boolean) => void) | undefined;
  let setAttachedEpochState: ((value: number | null) => void) | undefined;
  const initializeState = (snapshot: MutableSnapshot) => {
    snapshot.set(store.conversationByIndex(0), buildConversation(conversationId));
    jotaiStore.set(submissionByIndex(0), submission);
    jotaiStore.set(isSubmittingFamily(0), isSubmitting);
  };

  const SubmissionProbe = () => {
    const currentSubmission = useAtomValue(submissionByIndex(0));
    setSubmissionState = useSetAtom(submissionByIndex(0));
    setIsSubmittingState = useSetAtom(isSubmittingFamily(0));
    setAttachedEpochState = useSetAtom(activeGenerationCreatedAtByConvoId(conversationId));
    onSubmission?.(currentSubmission);
    return null;
  };
  const SubmissionStartProbe = () => {
    const currentStart = useAtomValue(submissionStartFamily(0));
    onSubmissionStart?.(currentStart);
    return null;
  };
  const PendingSteersProbe = () => {
    const steers = useAtomValue(pendingSteersByConvoId(conversationId));
    onPendingSteers?.(steers);
    return null;
  };
  const QueuedMessagesProbe = () => {
    const queued = useAtomValue(queuedMessagesByConvoId(conversationId));
    onQueuedMessages?.(queued);
    return null;
  };
  const SiblingIndexProbe = () => {
    const siblingIndex = useAtomValue(siblingIdxFamily(siblingKey(siblingIndexParentId)));
    if (siblingIndexParentId) {
      onSiblingIndex?.(siblingIndex);
    }
    return null;
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <RecoilRoot initializeState={initializeState}>
          <SteerHostTestProvider>
            <ChatHostTestProvider>
              <StreamHostTestProvider>
                <SubmissionProbe />
                <SubmissionStartProbe />
                <SiblingIndexProbe />
                <PendingSteersProbe />
                <QueuedMessagesProbe />
                <ChatSettingsContext.Provider
                  value={{
                    ...defaultChatSettings,
                    usePaneConversation,
                    config: {
                      ...defaultChatSettings.config,
                      retentionMode: mockStartupConfig?.interface?.retentionMode,
                      loaded: mockStartupConfigSettled,
                    },
                  }}
                >
                  {children}
                </ChatSettingsContext.Provider>
              </StreamHostTestProvider>
            </ChatHostTestProvider>
          </SteerHostTestProvider>
        </RecoilRoot>
      </JotaiProvider>
    </QueryClientProvider>
  );

  const initialProps: ResumeProps = { conversationId };
  return {
    queryClient,
    jotaiStore,
    getMessages,
    setSubmission: (nextSubmission: TSubmission | null) => setSubmissionState?.(nextSubmission),
    setIsSubmitting: (value: boolean) => setIsSubmittingState?.(value),
    setAttachedGenerationCreatedAt: (value: number | null) => setAttachedEpochState?.(value),
    ...renderHook(
      (props?: ResumeProps) =>
        useResumeOnLoad(
          props?.conversationId ?? conversationId,
          getMessages,
          0,
          props?.messagesLoaded ?? messagesLoaded,
        ),
      { wrapper, initialProps },
    ),
  };
}

beforeEach(() => resetQueueFamilies());

afterEach(() => {
  resetSubmitting(getDefaultStore());
});

describe('useResumeOnLoad', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    mockUseStreamStatus.mockReset();
    mockUseStreamStatus.mockReturnValue({
      data: undefined,
      isSuccess: false,
      isFetching: false,
    });
    mockUseActiveJobs.mockReset();
    mockUseActiveJobs.mockReturnValue({ data: { activeJobIds: [] }, dataUpdatedAt: 1 });
    mockUseAgentQueuedTurns.mockReset();
    mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 1 });
    mockExtendActiveJobsGrace.mockReset();
    mockFileMap = {};
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not check for resume when a null-conversation submission matches a loaded user message', () => {
    renderUseResumeOnLoad({
      submission: buildSubmission(null),
      messages: [buildUserMessage(CONVERSATION_ID)],
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, false);
  });

  it('checks for resume when the active submission belongs to a different conversation', () => {
    renderUseResumeOnLoad({
      submission: buildSubmission(STALE_CONVERSATION_ID),
      messages: [buildUserMessage(CONVERSATION_ID)],
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
  });

  it('checks for resume when a null-conversation submission cannot be matched to loaded messages', () => {
    renderUseResumeOnLoad({
      submission: buildSubmission(null),
      messages: [buildUserMessage(CONVERSATION_ID, 'different-user-message')],
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
  });

  it('stops checking for resume after loaded messages prove a null-conversation submission belongs to the route', () => {
    const submission = buildSubmission(null);
    let messages: TMessage[] = [];
    const { rerender } = renderUseResumeOnLoad({
      submission,
      getMessages: () => messages,
    });

    expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, true);

    messages = [buildUserMessage(CONVERSATION_ID)];
    rerender();

    expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, false);
  });

  describe('a run started by another client', () => {
    /** Mirrors `ACTIVE_JOB_REARM_INTERVAL_MS` in the hook. */
    const ACTIVE_JOB_REARM_INTERVAL_MS = 5_000;

    const INACTIVE_STATUS = {
      isSuccess: true,
      isFetching: false,
      data: { active: false },
    };

    const ACTIVE_STATUS = {
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        createdAt: 4242,
        streamId: CONVERSATION_ID,
        resumeState: {
          aggregatedContent: [{ type: ContentTypes.TEXT, text: 'partial' }],
          responseMessageId: RESPONSE_MESSAGE_ID,
          userMessage: { messageId: USER_MESSAGE_ID, conversationId: CONVERSATION_ID },
        },
      },
    };

    it('stops asking about a conversation once it has answered inactive', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender } = renderUseResumeOnLoad({ messages: [] });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);

      rerender();

      /** Documents the gap this suite's next case closes: the status query is
       *  the only thing that could notice another client's run, and it is now
       *  switched off for the rest of this conversation's mount. */
      expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, false);
    });

    it('attaches when a job for the viewed conversation becomes active elsewhere', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(observedSubmissions[observedSubmissions.length - 1]).toBeNull();

      /** Another tab (or another device) sends into this same conversation.
       *  `/chat/active` is scoped to the user, not to the client that started
       *  the run, so this pane can see it — and it refetches on focus. */
      mockUseStreamStatus.mockClear();
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      /** Re-armed: the status query re-opens off the announcement... */
      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      /** ...and closes again once the attachment exists, rather than staying
       *  open for the run's whole lifetime. */
      expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, false);
      const attached = observedSubmissions[observedSubmissions.length - 1] as
        | (TSubmission & { resumeStreamId?: string; resumeGenerationCreatedAt?: number })
        | null;
      expect(attached?.resumeStreamId).toBe(CONVERSATION_ID);
      expect(attached?.resumeGenerationCreatedAt).toBe(4242);
    });

    it('restores the composer approval surface from the authoritative status snapshot', async () => {
      const pendingAction: Agents.PendingAction = {
        actionId: 'action-1',
        streamId: CONVERSATION_ID,
        conversationId: CONVERSATION_ID,
        createdAt: 4242,
        payload: {
          type: 'tool_approval',
          action_requests: [
            {
              name: 'bash_tool',
              tool_call_id: 'call-1',
              arguments: { command: 'npm test' },
            },
          ],
          review_configs: [
            {
              action_name: 'bash_tool',
              tool_call_id: 'call-1',
              allowed_decisions: ['approve', 'reject'],
            },
          ],
        },
      };
      mockUseStreamStatus.mockReturnValue({
        ...ACTIVE_STATUS,
        data: {
          ...ACTIVE_STATUS.data,
          status: 'requires_action',
          pendingAction,
          resumeState: {
            ...ACTIVE_STATUS.data.resumeState,
            pendingAction,
          },
        },
      });

      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(jotaiStore.get(pendingApprovalActionFamily(CONVERSATION_ID))).toEqual(pendingAction);
    });

    /** A reloaded forced-temporary run has no conversation row to read yet, so only the
     *  status snapshot knows the run is hidden; a hard-coded `false` would send it into
     *  history caches and request a title the server never creates. */
    it.each([true, false])(
      'rebuilds the submission with the server-recorded temporary state %s',
      async (isTemporary) => {
        const observedSubmissions: Array<TSubmission | null> = [];
        mockUseStreamStatus.mockReturnValue({
          ...ACTIVE_STATUS,
          data: { ...ACTIVE_STATUS.data, isTemporary },
        });

        renderUseResumeOnLoad({
          messages: [buildUserMessage(CONVERSATION_ID)],
          onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
        });
        await act(async () => {
          await Promise.resolve();
        });

        expect(observedSubmissions.at(-1)?.isTemporary).toBe(isTemporary);
      },
    );

    /** A run admitted before the administrator forced ephemeral retention recorded
     *  `isTemporary: false`, but the resume converts it; the rebuilt submission must
     *  already treat it as hidden so it never bumps the chat in the history caches. */
    it('treats a pre-policy run as temporary once retention is forced', async () => {
      mockStartupConfig = { interface: { retentionMode: RetentionMode.EPHEMERAL } };
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue({
        ...ACTIVE_STATUS,
        data: { ...ACTIVE_STATUS.data, isTemporary: false },
      });

      try {
        renderUseResumeOnLoad({
          messages: [buildUserMessage(CONVERSATION_ID)],
          onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
        });
        await act(async () => {
          await Promise.resolve();
        });

        expect(observedSubmissions.at(-1)?.isTemporary).toBe(true);
      } finally {
        mockStartupConfig = undefined;
      }
    });

    /** A status snapshot that lands before the startup config would otherwise be
     *  rebuilt without knowing the retention mode, and the conversation would then
     *  be marked processed so the arriving config could never correct it. */
    it('waits for the startup config before rebuilding the submission', async () => {
      mockStartupConfigSettled = false;
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue({
        ...ACTIVE_STATUS,
        data: { ...ACTIVE_STATUS.data, isTemporary: false },
      });

      try {
        const { rerender } = renderUseResumeOnLoad({
          messages: [buildUserMessage(CONVERSATION_ID)],
          onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(observedSubmissions.filter(Boolean)).toHaveLength(0);

        mockStartupConfig = { interface: { retentionMode: RetentionMode.EPHEMERAL } };
        mockStartupConfigSettled = true;
        rerender();
        await act(async () => {
          await Promise.resolve();
        });

        expect(observedSubmissions.at(-1)?.isTemporary).toBe(true);
      } finally {
        mockStartupConfig = undefined;
        mockStartupConfigSettled = true;
      }
    });

    /** The elapsed indicator's baseline must be the generation's real start:
     *  an attach with no surviving anchor (a reload, or a run another client
     *  started) rebuilds it clock-locally from the server-computed generation
     *  age, subtracted from the moment the status response ARRIVED — so
     *  neither cross-machine clock skew nor a slow history fetch between
     *  receipt and apply can distort the reading. */
    it('anchors the elapsed baseline via the server-computed generation age', async () => {
      const observedStarts: Array<number | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmissionStart: (start) => observedStarts.push(start),
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(observedStarts[observedStarts.length - 1]).toBeNull();

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue({
        ...ACTIVE_STATUS,
        dataUpdatedAt: 1_000_000,
        data: { ...ACTIVE_STATUS.data, elapsedMs: 30_000 },
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(observedStarts[observedStarts.length - 1]).toBe(1_000_000 - 30_000);
    });

    /** An older server without `elapsedMs` still beats counting from attach:
     *  the raw server start is adopted and the indicator clamps its skew. */
    it('falls back to the server-recorded generation start without elapsedMs', async () => {
      const observedStarts: Array<number | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmissionStart: (start) => observedStarts.push(start),
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(observedStarts[observedStarts.length - 1]).toBe(4242);
    });

    /** A reattach to the run this session already anchored must keep the ask
     *  baseline — the atom deliberately outlives the submission it timed. */
    it('preserves a surviving elapsed baseline over the server-recorded start', async () => {
      const observedStarts: Array<number | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        submissionStart: 1111,
        onSubmissionStart: (start) => observedStarts.push(start),
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(observedStarts[observedStarts.length - 1]).toBe(1111);
    });

    it('restores an externally started regeneration after history refreshes', async () => {
      const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
      const olderResponse = {
        messageId: 'older-response',
        parentMessageId: rootUser.messageId,
        conversationId: CONVERSATION_ID,
        text: 'Older response',
        isCreatedByUser: false,
      } as TMessage;
      const newerResponse = {
        messageId: 'newer-response',
        parentMessageId: rootUser.messageId,
        conversationId: CONVERSATION_ID,
        text: 'Newer response',
        isCreatedByUser: false,
      } as TMessage;
      const observedSubmissions: Array<TSubmission | null> = [];
      let messages = [rootUser];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender, queryClient } = renderUseResumeOnLoad({
        getMessages: () => messages,
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      messages = [rootUser, newerResponse, olderResponse];
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: true,
          status: 'running',
          createdAt: 4242,
          streamId: CONVERSATION_ID,
          resumeState: {
            aggregatedContent: [{ type: ContentTypes.TEXT, text: 'regenerating' }],
            responseMessageId: `${olderResponse.messageId}_`,
            userMessage: {
              messageId: rootUser.messageId,
              conversationId: CONVERSATION_ID,
            },
          },
        },
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(invalidate).toHaveBeenCalledWith({
        queryKey: [QueryKeys.messages, CONVERSATION_ID],
      });
      const attached = observedSubmissions[observedSubmissions.length - 1];
      expect(attached?.isRegenerate).toBe(true);
      expect(attached?.initialResponse?.messageId).toBe(`${olderResponse.messageId}_`);
      expect(attached?.messages?.map((message) => message.messageId)).toEqual([
        rootUser.messageId,
        newerResponse.messageId,
        olderResponse.messageId,
      ]);
      expect(attached?.regenerateMessages?.map((message) => message.messageId)).toEqual([
        rootUser.messageId,
        newerResponse.messageId,
        olderResponse.messageId,
      ]);
    });

    it('re-arms once per run rather than on every poll of the active list', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender } = renderUseResumeOnLoad({ messages: [] });
      await act(async () => {
        await Promise.resolve();
      });

      /** The job is listed, but the status read that answers the announcement
       *  finds it already finished — a run that ended between the two calls. */
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);

      mockUseStreamStatus.mockClear();
      /** The list keeps reporting the same job on its heartbeat. Each poll is a
       *  fresh fetch stamp, so the effect does run — only the elapsed-time gate
       *  stops it from re-reading status every time. */
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 3,
      });
      rerender();
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 4,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).not.toHaveBeenCalledWith(CONVERSATION_ID, true);
    });

    it('forces fresh status and history reads instead of trusting warm caches', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender, queryClient } = renderUseResumeOnLoad({ messages: [] });
      await act(async () => {
        await Promise.resolve();
      });

      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      /** An inactive status answered inside its `staleTime` is still fresh, so
       *  re-enabling the query would replay "nothing running" and the
       *  announcement would be consumed without ever attaching. */
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: ['streamStatus', CONVERSATION_ID],
      });
      /** History has to be authoritative whichever way the status lands: the
       *  resume submission and `finalHandler` both build on this snapshot. */
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: [QueryKeys.messages, CONVERSATION_ID],
      });
    });

    it('refetches history even when the announced run has already finished', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      /** Announced, but the run ends before the status read answers. Nothing
       *  attaches — so the refetch is the entire repair, and without it the
       *  turns that other client just completed stay missing here. */
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(observedSubmissions[observedSubmissions.length - 1]).toBeNull();
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: [QueryKeys.messages, CONVERSATION_ID],
      });
    });

    it('answers a second external run that never left the list', async () => {
      const nowSpy = jest.spyOn(Date, 'now');
      let clock = 1_000_000;
      nowSpy.mockImplementation(() => clock);

      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender } = renderUseResumeOnLoad({ messages: [] });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      mockUseStreamStatus.mockClear();
      /**
       * The first run ended and a second began between two polls of the active
       * list, so the list reads `[conversationId]` the whole time and never
       * shows the gap a latch would need. Only elapsed time distinguishes them.
       */
      clock += ACTIVE_JOB_REARM_INTERVAL_MS + 1;
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 3,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      nowSpy.mockRestore();
    });

    it('re-arms again for the next run once the previous one leaves the list', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender } = renderUseResumeOnLoad({ messages: [] });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({ data: { activeJobIds: [] }, dataUpdatedAt: 1 });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      mockUseStreamStatus.mockClear();
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
    });

    it('attaches to a continuation when the finished run left its submission installed', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      /**
       * The FINAL path never clears the submission atom, so a pane that just
       * finished a run still holds it. When a background tool dispatch (or any
       * server-side continuation) then starts the next generation, that stale
       * bookkeeping is the only thing standing between the announcement and the
       * attachment — and it is not an attachment: nothing is streaming.
       */
      const { rerender } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: false,
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseStreamStatus.mockClear();
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      const attached = observedSubmissions[observedSubmissions.length - 1] as
        | (TSubmission & { resumeStreamId?: string })
        | null;
      expect(attached?.resumeStreamId).toBe(CONVERSATION_ID);
    });

    describe('announced before the history shows whose the finished submission is', () => {
      /** The run of a follow-up, which has a user message of its own. */
      const running = (createdAt = 4242) => ({
        ...ACTIVE_STATUS,
        data: {
          ...ACTIVE_STATUS.data,
          createdAt,
          resumeState: {
            ...ACTIVE_STATUS.data.resumeState,
            responseMessageId: 'follow-up-1_',
            userMessage: { messageId: 'follow-up-1', conversationId: CONVERSATION_ID },
          },
        },
      });
      const settle = () => act(async () => void (await Promise.resolve()));
      const announce = (dataUpdatedAt: number, conversationId = CONVERSATION_ID) =>
        mockUseActiveJobs.mockReturnValue({
          data: { activeJobIds: [conversationId] },
          dataUpdatedAt,
        });

      /** What the first turn of a new chat leaves behind: no conversation id, and nothing live. */
      const arrange = (
        options: Partial<Parameters<typeof renderUseResumeOnLoad>[0]> = {},
      ): ReturnType<typeof renderUseResumeOnLoad> & { attached: () => string | undefined } => {
        let current: (TSubmission & { resumeStreamId?: string }) | null = null;
        const view = renderUseResumeOnLoad({
          submission: buildSubmission(null),
          messagesLoaded: false,
          messages: [buildUserMessage(CONVERSATION_ID)],
          onSubmission: (submission) => (current = submission),
          ...options,
        });
        return { ...view, attached: () => current?.resumeStreamId };
      };

      it('attaches once the history has loaded', async () => {
        const { rerender, attached } = arrange();
        mockUseStreamStatus.mockReturnValue(running());
        announce(2);
        rerender({ messagesLoaded: false });
        await settle();
        expect(attached()).toBeUndefined();

        rerender({ messagesLoaded: true });
        await settle();
        expect(attached()).toBe(CONVERSATION_ID);
      });

      it.each([
        ['with what the pane already shows', () => [buildUserMessage(CONVERSATION_ID)]],
        ['with nothing to show', () => undefined],
      ])('attaches once the history request has failed, %s', async (_name, getMessages) => {
        const { rerender, attached, queryClient } = arrange({ getMessages });
        let fail: () => void = () => undefined;
        const history = new QueryObserver(queryClient, {
          queryKey: ['failing-history'],
          queryFn: () => new Promise((_resolve, reject) => (fail = () => reject(new Error('500')))),
        });
        history.subscribe(() => undefined);
        /** The way a chat session tells that its history has settled. */
        const loaded = () => {
          const { isLoading, isFetching } = history.getCurrentResult();
          return { messagesLoaded: !isLoading && !isFetching };
        };
        mockUseStreamStatus.mockReturnValue(running());
        announce(2);
        rerender(loaded());
        await settle();
        expect(attached()).toBeUndefined();

        await act(async () => fail());
        await waitFor(() => expect(loaded()).toEqual({ messagesLoaded: true }));
        rerender(loaded());
        await settle();
        expect(attached()).toBe(CONVERSATION_ID);
      });

      it('goes on asking for a history that does not answer', async () => {
        let clock = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => clock);
        const { rerender, queryClient, attached } = arrange();
        const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
        const asked = () =>
          invalidate.mock.calls.filter(
            ([filters]) =>
              JSON.stringify((filters as { queryKey?: unknown })?.queryKey) ===
              JSON.stringify([QueryKeys.messages, CONVERSATION_ID]),
          ).length;
        for (const beat of [2, 3, 4]) {
          clock += ACTIVE_JOB_REARM_INTERVAL_MS + 1;
          announce(beat);
          rerender({ messagesLoaded: false });
          await settle();
          expect(asked()).toBe(beat - 1);
        }

        mockUseStreamStatus.mockReturnValue(running());
        rerender({ messagesLoaded: true });
        await settle();
        expect(attached()).toBe(CONVERSATION_ID);
      });

      it('drops the announcement when the user opens another chat', async () => {
        const { rerender, attached } = arrange();
        mockUseStreamStatus.mockReturnValue(running());
        announce(2);
        rerender({ messagesLoaded: false });
        await settle();

        mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
        for (const messagesLoaded of [false, true]) {
          rerender({ conversationId: STALE_CONVERSATION_ID, messagesLoaded });
          await settle();
        }
        expect(attached()).toBeUndefined();
        expect(mockUseStreamStatus).not.toHaveBeenCalledWith(CONVERSATION_ID, true);
        expect(mockUseStreamStatus).toHaveBeenCalledWith(STALE_CONVERSATION_ID, true);
      });

      it('attaches to the latest of two runs that were announced while it loaded', async () => {
        const { rerender, attached, jotaiStore } = arrange();
        for (const [beat, createdAt] of [
          [2, 4242],
          [3, 5353],
        ]) {
          mockUseStreamStatus.mockReturnValue(running(createdAt));
          announce(beat);
          rerender({ messagesLoaded: false });
          await settle();
        }
        rerender({ messagesLoaded: true });
        await settle();
        expect(attached()).toBe(CONVERSATION_ID);
        expect(jotaiStore.get(activeGenerationCreatedAtByConvoId(CONVERSATION_ID))).toBe(5353);
      });

      it('leaves a first turn alone that is still being written', async () => {
        const { rerender, jotaiStore } = arrange({ isSubmitting: true });
        const first = jotaiStore.get(submissionByIndex(0));
        announce(2);
        for (const messagesLoaded of [false, true]) {
          rerender({ messagesLoaded });
          await settle();
        }
        expect(jotaiStore.get(submissionByIndex(0))).toBe(first);
        expect(mockUseStreamStatus).not.toHaveBeenCalledWith(CONVERSATION_ID, true);
      });
    });

    it('leaves a resumed attachment alone before its stream has opened', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      /**
       * A resume installs its submission and only reads as submitting once the
       * stream opens, so between those two points a submission exists with
       * `isSubmitting` still false. An announcement landing there must not
       * mistake it for the leftovers of a finished run and tear down the
       * attachment this hook just built. The epoch is stamped first for exactly
       * this reason.
       */
      const { rerender } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: false,
        attachedGenerationCreatedAt: 4242,
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(observedSubmissions[observedSubmissions.length - 1]).not.toBeNull();
    });

    it('leaves a streaming attachment alone when its own run is announced', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: true,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseStreamStatus.mockClear();
      /** This pane's own run is what the list is reporting. */
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).not.toHaveBeenCalledWith(CONVERSATION_ID, true);
    });

    it('declares an owed successor so the active list keeps being asked', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * A queued turn the backend has taken ownership of: `useQueueDrain`
       * declines the boundary, so no submission is built here and the run must
       * be recognised from the active list — which finishing the previous run
       * empties. Saying the successor is owed is what keeps that list live,
       * rather than betting on how long admission takes.
       */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [{ status: 'queued' }], dataUpdatedAt: 2 });

      renderUseResumeOnLoad({ messages: [buildUserMessage(CONVERSATION_ID)] });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);
    });

    it('declares nothing owed while its own run is the one in flight', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({ data: [{ status: 'queued' }], dataUpdatedAt: 2 });

      /** The queued turn is waiting behind a run this pane is already
       *  streaming; that attachment is what will report the successor. */
      renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: true,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
    });

    it('declares nothing owed for a turn the server cannot admit', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ status: 'claimed', failure: { code: 'ADMISSION_INDETERMINATE' } }],
        dataUpdatedAt: 2,
      });

      renderUseResumeOnLoad({ messages: [buildUserMessage(CONVERSATION_ID)] });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
    });

    it('keeps listening after the admitted receipt is dropped, until the list reports the run', async () => {
      jest.useFakeTimers();
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * Admission outlasted the handover window, so the wall-clock fallback is
       * already spent by the time the turn is admitted. The receipt reports
       * `admitted` for one fetch and is then dropped from the projection —
       * before the active list has observed the run it started. Keying on the
       * receipt alone stops listening in exactly that gap.
       */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [{ status: 'queued' }], dataUpdatedAt: 2 });
      const { rerender } = renderUseResumeOnLoad({ messages: [buildUserMessage(CONVERSATION_ID)] });
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ status: 'admitted' }],
        dataUpdatedAt: 3,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 4 });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      /** Receipt gone, list still empty: the owed state has to carry this. */
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      /** The list naming the conversation is an announcement, not delivery —
       *  it carries no generation identity, so it cannot prove the successor
       *  exists. It arms a status read; attaching to a generation other than
       *  the predecessor's is what finally releases the owed state. */
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 5,
      });
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      await act(async () => {
        jest.advanceTimersByTime(ACTIVE_JOB_REARM_INTERVAL_MS + 1);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
      jest.useRealTimers();
    });

    it('arms off an owed receipt alone, without waiting for the list', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseStreamStatus.mockClear();
      /** The run started and will be over before the next list poll. The
       *  status read is the authoritative answer and must not wait on it. */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ status: 'admitted' }],
        dataUpdatedAt: 2,
      });
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      const attached = observedSubmissions[observedSubmissions.length - 1] as
        | (TSubmission & { resumeStreamId?: string })
        | null;
      expect(attached?.resumeStreamId).toBe(CONVERSATION_ID);
    });

    it('retires a remounted reveal after fresh inactive status and restored successor history', async () => {
      mockUseStreamStatus.mockReturnValue({ ...INACTIVE_STATUS, isSuccess: false });
      mockUseAgentQueuedTurns.mockReturnValue({ data: [] });
      const messages = [
        buildUserMessage(CONVERSATION_ID),
        { messageId: 'successor', parentMessageId: 'response' } as TMessage,
      ];
      const { rerender, jotaiStore, queryClient } = renderUseResumeOnLoad({ messages });
      const family = revealedQueuedTurnFamily(CONVERSATION_ID);
      act(() => {
        queryClient.setQueryData([QueryKeys.messages, CONVERSATION_ID], messages);
        jotaiStore.set(family, {
          clientRequestId: 'queued',
          parentMessageId: 'response',
          generationCreatedAt: 41,
          text: 'queued',
          revealedAt: new Date(Date.now() - 60_000).toISOString(),
        });
      });
      mockUseStreamStatus.mockReturnValue({ ...INACTIVE_STATUS, dataUpdatedAt: Date.now() + 1 });
      rerender();
      expect(jotaiStore.get(family)).toBeNull();
    });

    it('lets the owed state lapse once the receipt has gone quiet for the window', async () => {
      jest.useFakeTimers();
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({ data: [{ status: 'queued' }], dataUpdatedAt: 2 });
      const { rerender, jotaiStore } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      const revealFamily = revealedQueuedTurnFamily(CONVERSATION_ID);
      jotaiStore.set(revealFamily, {
        clientRequestId: 'queued',
        parentMessageId: 'response',
        generationCreatedAt: 41,
        text: 'queued',
        revealedAt: new Date().toISOString(),
      });

      /** A long wait behind an unadmitted turn must not burn the window: the
       *  countdown starts only when the receipt stops reporting. */
      await act(async () => {
        jest.advanceTimersByTime(ACTIVE_JOB_REARM_INTERVAL_MS * 20);
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      expect(jotaiStore.get(revealFamily)).not.toBeNull();
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 3 });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      await act(async () => {
        jest.advanceTimersByTime(30_000 + 1);
      });
      rerender();
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
      expect(jotaiStore.get(revealFamily)).toBeNull();
      jest.useRealTimers();
    });

    it('does not count the predecessor attachment as delivery of the successor', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * The turn was queued behind this pane's own run, so its receipt is
       * admitted while that predecessor is still attached. If that attachment
       * counted as delivery the latch would be cleared — or never recorded —
       * and once the predecessor closes and the receipt is gone, nothing would
       * be left to notice the successor.
       */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ status: 'admitted' }],
        dataUpdatedAt: 2,
      });
      const { rerender, setIsSubmitting, setAttachedGenerationCreatedAt } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: true,
        attachedGenerationCreatedAt: 1000,
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });
      /** Attached to the predecessor: nothing to poll for yet, nothing to arm. */
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);

      /** Predecessor ends: its FINAL clears the epoch and submitting state and
       *  leaves the finished submission installed; the list is already empty
       *  from the optimistic removal, and the receipt is dropped. */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 3 });
      mockUseStreamStatus.mockClear();
      mockUseStreamStatus.mockReturnValue(ACTIVE_STATUS);
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      /** The latch carried the handover: with the receipt gone and the list
       *  empty, the pane still declared the successor owed... */
      expect(mockUseActiveJobs).toHaveBeenCalledWith(true, true);
      /** ...which armed the status read, which attached to the successor. */
      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      const attached = observedSubmissions[observedSubmissions.length - 1] as
        | (TSubmission & { resumeStreamId?: string; resumeGenerationCreatedAt?: number })
        | null;
      expect(attached?.resumeStreamId).toBe(CONVERSATION_ID);
      expect(attached?.resumeGenerationCreatedAt).toBe(4242);
      /** And attaching to a generation other than the predecessor's is the
       *  delivery that releases it. */
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
    });

    it('treats attachment to a different generation as delivery', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ status: 'admitted' }],
        dataUpdatedAt: 2,
      });
      const { rerender, setIsSubmitting, setAttachedGenerationCreatedAt } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: true,
        attachedGenerationCreatedAt: 1000,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      /** Receipt gone, and this pane is now attached to a newer epoch — that
       *  IS the successor, so nothing remains owed once it detaches again. */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 3 });
      await act(async () => {
        setAttachedGenerationCreatedAt(2000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
    });

    it('does not let a listed, unattached predecessor deliver the successor', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * The predecessor runs elsewhere: this pane is not attached, but the
       * active list names the conversation. The list has no generation identity,
       * so being listed cannot prove the successor exists — treating it as
       * delivery means the latch is never recorded, and a successor that runs
       * inside a poll gap after the predecessor ends is never seen.
       */
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'queued', expectedPredecessorCreatedAt: 1000 }],
        dataUpdatedAt: 2,
      });
      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      /** Predecessor ends and the successor is admitted, runs, and finishes
       *  between two polls: list empty again, receipt already dropped. The
       *  first arm happened at mount (the listed predecessor announced), so
       *  step past the throttle before the transition. */
      const nowSpy = jest.spyOn(Date, 'now');
      const later = Date.now() + ACTIVE_JOB_REARM_INTERVAL_MS + 1;
      nowSpy.mockImplementation(() => later);
      mockUseActiveJobs.mockReturnValue({ data: { activeJobIds: [] }, dataUpdatedAt: 3 });
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 3 });
      mockUseStreamStatus.mockClear();
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      /** Still owed — the latch survived the listed predecessor — so the pane
       *  keeps asking and re-reads status/history instead of going idle. */
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);
      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      nowSpy.mockRestore();
    });

    it('learns the predecessor from a generation seen while the turn still waits', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /** Enqueued elsewhere without a boundary, so the only way to learn which
       *  generation is the predecessor is to see it live while the receipt is
       *  still queued. Once the turn is admitted, that same generation must
       *  not read as the successor just because a boundary was never sent. */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'queued' }],
        dataUpdatedAt: 2,
      });
      const { rerender, setIsSubmitting, setAttachedGenerationCreatedAt } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: false,
        attachedGenerationCreatedAt: null,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      /** Predecessor becomes live here while the turn is still queued. */
      await act(async () => {
        setIsSubmitting(true);
        setAttachedGenerationCreatedAt(1000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      /** Turn admitted while that same generation is still attached. */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'admitted' }],
        dataUpdatedAt: 3,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      /** Predecessor ends; receipt dropped. */
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 4 });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);
    });

    it('re-arms history only on a receipt transition, not on every receipt poll', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      const historyRefetches = () =>
        invalidate.mock.calls.filter(([options]) => {
          const key = (options as { queryKey?: unknown } | undefined)?.queryKey;
          return Array.isArray(key) && key[0] === QueryKeys.messages;
        }).length;

      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'queued' }],
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(historyRefetches()).toBe(1);

      /** The same queued receipt, refetched on its two-second heartbeat while
       *  admission is delayed. Nothing has happened; nothing should download. */
      const nowSpy = jest.spyOn(Date, 'now');
      let clock = Date.now();
      nowSpy.mockImplementation(() => clock);
      for (const stamp of [3, 4, 5]) {
        clock += ACTIVE_JOB_REARM_INTERVAL_MS + 1;
        mockUseAgentQueuedTurns.mockReturnValue({
          data: [{ queuedTurnId: 'q1', status: 'queued' }],
          dataUpdatedAt: stamp,
        });
        /** The active list polls on its own heartbeat while a successor is
         *  owed, so the arm DOES re-enter here — only the gate keeps it from
         *  downloading history again. */
        mockUseActiveJobs.mockReturnValue({ data: { activeJobIds: [] }, dataUpdatedAt: stamp });
        rerender();
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(historyRefetches()).toBe(1);

      /** Admission is a transition: now history matters again. */
      clock += ACTIVE_JOB_REARM_INTERVAL_MS + 1;
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'admitted' }],
        dataUpdatedAt: 6,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(historyRefetches()).toBe(2);
      nowSpy.mockRestore();
    });

    it.each(['queued', 'claimed', 'admitted'])(
      'retains off-screen admission ownership while a cached receipt is %s',
      async (status) => {
        jest.useFakeTimers();
        mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
        mockUseAgentQueuedTurns.mockReturnValue({
          data: [{ queuedTurnId: 'q1', status }],
          dataUpdatedAt: 2,
        });
        const { rerender, queryClient, jotaiStore } = renderUseResumeOnLoad({
          messages: [buildUserMessage(CONVERSATION_ID)],
        });
        const family = revealedQueuedTurnFamily(CONVERSATION_ID);
        act(() => {
          jotaiStore.set(family, {
            clientRequestId: 'request',
            parentMessageId: 'response',
            generationCreatedAt: 41,
            text: 'queued',
            revealedAt: new Date().toISOString(),
          });
          queryClient.setQueryData(agentQueuedTurnsQueryKey(CONVERSATION_ID), [
            { queuedTurnId: 'q1', status },
          ]);
        });
        mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 3 });
        rerender({ conversationId: STALE_CONVERSATION_ID });
        await act(async () => {
          jest.advanceTimersByTime(30_001);
        });
        expect(jotaiStore.get(family)).not.toBeNull();
        mockUseAgentQueuedTurns.mockReturnValue({
          data: [{ queuedTurnId: 'q1', status }],
          dataUpdatedAt: 4,
        });
        rerender({ conversationId: CONVERSATION_ID });
        expect(jotaiStore.get(family)).not.toBeNull();
        jest.useRealTimers();
      },
    );

    it('expires the owed state on an absolute window even while its conversation is off-screen', async () => {
      jest.useFakeTimers();
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'queued' }],
        dataUpdatedAt: 2,
      });
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      /** Navigate away. No receipts are observed for an off-screen
       *  conversation, so the latch must start its window now rather than
       *  waiting for a return it may never get. */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 3 });
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      rerender({ conversationId: STALE_CONVERSATION_ID });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(30_000 + 1);
      });

      /** Window spent off-screen: one repair refetch for THAT conversation. */
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: [QueryKeys.messages, CONVERSATION_ID],
      });

      /** Returning must not reopen it. */
      rerender({ conversationId: CONVERSATION_ID });
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
      jest.useRealTimers();
    });

    it('settles when the successor attaches while its admitted receipt is still cached', async () => {
      const depthErrors: string[] = [];
      const consoleError = jest.spyOn(console, 'error').mockImplementation((...args) => {
        const text = args.map(String).join(' ');
        if (text.includes('Maximum update depth')) {
          depthErrors.push(text);
        }
      });
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * The receipt carries the predecessor epoch and stays `admitted` in the
       * cache for a fetch after the successor attaches. Attachment to a
       * different generation is delivery — but the same still-reporting
       * receipt must not immediately relatch, or clear/relatch cycles
       * synchronously until the cache moves on.
       */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'admitted', effectivePredecessorCreatedAt: 1000 }],
        dataUpdatedAt: 2,
      });
      const { rerender, setIsSubmitting, setAttachedGenerationCreatedAt } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: false,
        attachedGenerationCreatedAt: null,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      /** The successor (a different generation than the boundary) attaches. */
      await act(async () => {
        setIsSubmitting(true);
        setAttachedGenerationCreatedAt(2000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(depthErrors).toHaveLength(0);
      /** Delivered: with the receipt still cached, nothing is owed and the
       *  fallback window was restarted from this live observation. */
      expect(mockExtendActiveJobsGrace).toHaveBeenCalledTimes(1);
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
      consoleError.mockRestore();
    });

    it("does not let a remount's cached receipt reopen a window that already started", async () => {
      jest.useFakeTimers();
      jest.setSystemTime(1_000_000);
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'queued' }],
        dataUpdatedAt: 900_000,
      });
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      /** Leave: the window starts now (quietSince = 1_000_000). Receipts are
       *  fetched per conversation, so the other conversation reports none. */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 900_000 });
      rerender({ conversationId: STALE_CONVERSATION_ID });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });

      /** Return: React Query first exposes the receipt cached BEFORE the
       *  window started, while its refetch is still in flight. That stale
       *  observation must not reset the clock. */
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'queued' }],
        dataUpdatedAt: 900_000,
      });
      rerender({ conversationId: CONVERSATION_ID });
      await act(async () => {
        await Promise.resolve();
      });
      /** The authoritative refetch: the turn is gone. */
      mockUseAgentQueuedTurns.mockReturnValue({ data: [], dataUpdatedAt: 1_010_500 });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      /** Absolute expiry: 30s from the ORIGINAL start, not from the return. */
      await act(async () => {
        jest.advanceTimersByTime(20_000 + 1);
      });
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: [QueryKeys.messages, CONVERSATION_ID],
      });
      rerender();
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
      jest.useRealTimers();
    });

    it('tracks delivery per queued turn, not per receipt set', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * Two turns queued elsewhere behind the same generation. Delivering the
       * first must not mark the second delivered — and the first successor,
       * now the live link the second turn waits behind, is the SECOND turn's
       * predecessor, not its successor.
       */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [
          { queuedTurnId: 'q1', status: 'queued', expectedPredecessorCreatedAt: 1000 },
          { queuedTurnId: 'q2', status: 'queued', expectedPredecessorCreatedAt: 1000 },
        ],
        dataUpdatedAt: 2,
      });
      const { rerender, setIsSubmitting, setAttachedGenerationCreatedAt } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: true,
        attachedGenerationCreatedAt: 1000,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      /** q1 admitted; predecessor ends; pane attaches to q1's successor (2000). */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [
          { queuedTurnId: 'q1', status: 'admitted', effectivePredecessorCreatedAt: 1000 },
          { queuedTurnId: 'q2', status: 'queued', expectedPredecessorCreatedAt: 1000 },
        ],
        dataUpdatedAt: 3,
      });
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        setIsSubmitting(true);
        setAttachedGenerationCreatedAt(2000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      /** q1's receipt dropped; q2 still queued; successor 2000 finishes. The
       *  pane must still owe q2 — the whole point of per-turn tracking. */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q2', status: 'queued', expectedPredecessorCreatedAt: 1000 }],
        dataUpdatedAt: 4,
      });
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      /** Pane re-attaches to 2000 (still q1's successor, q2's predecessor);
       *  q2 is admitted while it is live, and its receipt still names only the
       *  chain's ROOT. The link learned while q2 waited must outrank that: the
       *  live 2000 is q2's predecessor, not its delivery. */
      await act(async () => {
        setIsSubmitting(true);
        setAttachedGenerationCreatedAt(2000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q2', status: 'admitted', expectedPredecessorCreatedAt: 1000 }],
        dataUpdatedAt: 5,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      /** q2's own successor (3000) is the delivery. */
      await act(async () => {
        setIsSubmitting(true);
        setAttachedGenerationCreatedAt(3000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
    });

    it("keeps one conversation's owed state when another also owes a run", async () => {
      jest.useFakeTimers();
      jest.setSystemTime(2_000_000);
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'a1', status: 'queued' }],
        dataUpdatedAt: 1_999_000,
      });
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });

      /** Navigate to B, which reports its own queued turn. A's latch must
       *  survive, and A's expiry must still fire while B is on screen. */
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'b1', status: 'queued' }],
        dataUpdatedAt: 2_000_500,
      });
      rerender({ conversationId: STALE_CONVERSATION_ID });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(30_000 + 1);
      });

      expect(invalidate).toHaveBeenCalledWith({
        queryKey: [QueryKeys.messages, CONVERSATION_ID],
      });
      /** B's own owed state is untouched by A's expiry. */
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);
      jest.useRealTimers();
    });

    it('does not treat a live generation as delivery when no boundary is known', async () => {
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);
      /**
       * Latched while unattached, from a receipt that carries no boundary, then
       * a generation comes live. It could be the predecessor as easily as the
       * successor; guessing "delivered" would silence the poll while the run is
       * still owed. Stay owed and let the bounded expiry be the fallback.
       */
      mockUseAgentQueuedTurns.mockReturnValue({
        data: [{ queuedTurnId: 'q1', status: 'admitted' }],
        dataUpdatedAt: 2,
      });
      const { rerender, setIsSubmitting, setAttachedGenerationCreatedAt } = renderUseResumeOnLoad({
        submission: buildSubmission(CONVERSATION_ID),
        isSubmitting: false,
        attachedGenerationCreatedAt: null,
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);

      await act(async () => {
        setIsSubmitting(true);
        setAttachedGenerationCreatedAt(1000);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        setIsSubmitting(false);
        setAttachedGenerationCreatedAt(null);
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockExtendActiveJobsGrace).not.toHaveBeenCalled();
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);
    });

    it('does not re-arm for a conversation that is not the one being viewed', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(INACTIVE_STATUS);

      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await act(async () => {
        await Promise.resolve();
      });

      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [STALE_CONVERSATION_ID] },
        dataUpdatedAt: 2,
      });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, false);
      expect(observedSubmissions[observedSubmissions.length - 1]).toBeNull();
    });
  });

  describe('a conversation the server continues by itself', () => {
    /** Mirrors `ACTIVE_JOB_REARM_INTERVAL_MS` in the hook. */
    const REARM_INTERVAL_MS = 5_000;
    const EVENT_REPLY_ID = 'event-reply-1';
    const WATCH = { id: 'watch_1', conversationId: CONVERSATION_ID, item: 'github:pr:101#7' };

    const inactive = (terminalOutcome?: Agents.TerminalOutcome) => ({
      isSuccess: true,
      isFetching: false,
      data: { active: false, terminalOutcome },
    });
    const finished = (createdAt: number, responseMessageId = EVENT_REPLY_ID) =>
      inactive({
        createdAt,
        status: 'complete',
        userMessageId: 'event-turn-1',
        responseMessageId,
      });
    /** The Watching row's list, cached the way that row leaves it. */
    const following =
      (...watches: Array<typeof WATCH & { paused?: string }>) =>
      (client: QueryClient) =>
        client.setQueryData([QueryKeys.agentEventWatches, CONVERSATION_ID], watches);

    let clock: number;
    let heartbeat: number;
    beforeEach(() => {
      clock = 1_000_000;
      heartbeat = 1;
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
    });

    /** One poll of the active list, a rearm interval later, with nothing listed. */
    const beat = async (rerender: () => void) => {
      clock += REARM_INTERVAL_MS + 1;
      heartbeat += 1;
      mockUseActiveJobs.mockReturnValue({ data: { activeJobIds: [] }, dataUpdatedAt: heartbeat });
      rerender();
      await act(async () => {
        await Promise.resolve();
      });
    };

    const settle = () =>
      act(async () => {
        await Promise.resolve();
      });

    /** A history read that came back, holding what the pane already shows. */
    const land = (client: QueryClient, rows: TMessage[] = [buildUserMessage(CONVERSATION_ID)]) =>
      act(async () => {
        client.setQueryData([QueryKeys.messages, CONVERSATION_ID], rows);
      });

    /** A fresh object each time, as each status read's answer is. */
    const going = () => ({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        createdAt: 4242,
        streamId: CONVERSATION_ID,
        resumeState: {
          aggregatedContent: [{ type: ContentTypes.TEXT, text: 'partial' }],
          responseMessageId: RESPONSE_MESSAGE_ID,
          userMessage: { messageId: USER_MESSAGE_ID, conversationId: CONVERSATION_ID },
        },
      },
    });

    const historyReads = (invalidate: jest.SpyInstance) =>
      invalidate.mock.calls.filter(
        ([filters]) =>
          JSON.stringify((filters as { queryKey?: unknown })?.queryKey) ===
          JSON.stringify([QueryKeys.messages, CONVERSATION_ID]),
      ).length;

    it('keeps the active list being asked while it follows something', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();

      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, true);
    });

    it('expects nothing from a watch its subscription has paused, or from none', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following({ ...WATCH, paused: 'subscription_off' }),
      });
      await settle();
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);

      renderUseResumeOnLoad({ messages: [buildUserMessage(CONVERSATION_ID)] });
      await settle();
      expect(mockUseActiveJobs).toHaveBeenLastCalledWith(true, false);
    });

    it('asks for the status again on each heartbeat, with nothing listed', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

      mockUseStreamStatus.mockClear();
      await beat(rerender);

      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['streamStatus', CONVERSATION_ID] });
      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
      /** No run is known to exist, so the conversation is not downloaded again for asking. */
      expect(historyReads(invalidate)).toBe(0);
    });

    it('does not ask the moment it learns to expect a run', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const invalidate = jest.fn().mockResolvedValue(undefined);
      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: (client) => {
          following(WATCH)(client);
          client.invalidateQueries = invalidate;
        },
      });
      await settle();

      /** Arriving already read the status once; a second read now would only repeat it. */
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('waits a heartbeat after a run it was attached to ends', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient, setSubmission, setIsSubmitting } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

      /** The user sends a turn here, and it runs for longer than a heartbeat. */
      await act(async () => {
        setSubmission(buildSubmission(CONVERSATION_ID));
        setIsSubmitting(true);
      });
      await beat(rerender);
      await beat(rerender);
      expect(invalidate).not.toHaveBeenCalled();

      /** Its end is not the moment to ask: that run wrote this history itself, and its
       *  submission is still what the pane holds. */
      await act(async () => {
        setIsSubmitting(false);
      });
      expect(invalidate).not.toHaveBeenCalled();

      await beat(rerender);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['streamStatus', CONVERSATION_ID] });
    });

    it('stays quiet between heartbeats for a conversation that follows nothing', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

      mockUseStreamStatus.mockClear();
      await beat(rerender);

      expect(invalidate).not.toHaveBeenCalled();
      expect(mockUseStreamStatus).not.toHaveBeenCalledWith(CONVERSATION_ID, true);
    });

    it('draws a run that started and finished between two reads', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

      /** The event's turn ran and ended inside the poll gap: the list never named it, and the
       *  outcome the status read carries is the only trace of it this pane will get. */
      mockUseStreamStatus.mockReturnValue(finished(7_000));
      await beat(rerender);

      expect(historyReads(invalidate)).toBe(1);
    });

    it('reads the history once for a finished run whose read landed without the reply', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseStreamStatus.mockReturnValue(finished(7_000));
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(1);

      /** The read came back and the reply is not in it (the user deleted it, say). Asking again
       *  on every heartbeat would download the conversation every five seconds for nothing. */
      clock += 200;
      await land(queryClient);
      for (let i = 0; i < 20; i += 1) {
        await beat(rerender);
      }
      expect(historyReads(invalidate)).toBe(1);

      mockUseStreamStatus.mockReturnValue(finished(9_000, 'event-reply-2'));
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(2);
    });

    it('asks for the history again when the read for a missed run failed', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseStreamStatus.mockReturnValue(finished(7_000));
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(1);

      /** Nothing came back: the history is as old as it was, and the turn is still missing.
       *  The messages query refetches on neither focus nor reconnect, so this is the retry. */
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(2);

      clock += 200;
      await land(queryClient);
      await beat(rerender);
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(2);
    });

    it('spaces out and stops the reads for a history that cannot be read', async () => {
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseStreamStatus.mockReturnValue(finished(7_000));

      /** Every read fails. Beats are 5 s apart: reads go out at beats 1, 2, 4, 8 and 16, each
       *  after twice the wait of the one before, and then no more. */
      const reads: number[] = [];
      for (let i = 1; i <= 40; i += 1) {
        await beat(rerender);
        reads.push(historyReads(invalidate));
      }
      expect([1, 2, 3, 4, 8, 16, 17, 40].map((at) => reads[at - 1])).toEqual([
        1, 2, 2, 3, 4, 5, 5, 5,
      ]);
    });

    it('leaves a history that already holds the reply alone', async () => {
      const reply = {
        ...buildUserMessage(CONVERSATION_ID, EVENT_REPLY_ID),
        isCreatedByUser: false,
      };
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID), reply as TMessage],
        seedQueryClient: following(WATCH),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      mockUseStreamStatus.mockReturnValue(finished(7_000));
      await beat(rerender);

      expect(historyReads(invalidate)).toBe(0);
    });

    describe('a history read just before the answer was saved', () => {
      /** What the server keeps of an answer when the page is closed while it is written. */
      const partial = {
        ...buildUserMessage(CONVERSATION_ID, EVENT_REPLY_ID),
        isCreatedByUser: false,
        unfinished: true,
      } as TMessage;
      const whole = { ...partial, unfinished: false };

      const open = async (status: ReturnType<typeof inactive>) => {
        let rows = [buildUserMessage(CONVERSATION_ID), partial];
        const invalidate = jest.fn().mockResolvedValue(undefined);
        const pane = renderUseResumeOnLoad({
          getMessages: () => rows,
          messagesLoaded: false,
          seedQueryClient: (client) => {
            client.setQueryData([QueryKeys.messages, CONVERSATION_ID], rows);
            client.invalidateQueries = invalidate;
          },
        });
        clock += 50;
        mockUseStreamStatus.mockReturnValue(status);
        pane.rerender({ messagesLoaded: true });
        await settle();
        return {
          ...pane,
          reads: () => historyReads(invalidate as unknown as jest.SpyInstance),
          land: async (reply: TMessage) => {
            pane.rerender({ messagesLoaded: false });
            clock += 50;
            rows = [rows[0], reply];
            await land(pane.queryClient, rows);
            pane.rerender({ messagesLoaded: true });
            await settle();
          },
        };
      };

      it('is read again, and the answer counts as pending until then', async () => {
        const pane = await open(finished(7_000));
        expect(pane.reads()).toBe(1);
        expect(pane.result.current).toBe(true);

        await pane.land(whole);
        expect(pane.result.current).toBe(false);
        expect(pane.reads()).toBe(1);
      });

      it('ends the wait when the saved answer is still not whole', async () => {
        const pane = await open(finished(7_000));
        await pane.land(partial);
        expect(pane.result.current).toBe(false);
        expect(pane.reads()).toBe(1);
      });

      it('is left alone for an answer that really stopped', async () => {
        const stopped: Agents.TerminalOutcome = {
          createdAt: 7_000,
          status: 'aborted',
          userMessageId: 'event-turn-1',
          responseMessageId: EVENT_REPLY_ID,
        };
        const pane = await open(inactive(stopped));
        expect(pane.reads()).toBe(0);
        expect(pane.result.current).toBe(false);
      });
    });

    it('refreshes an already loaded reply when the status read found an expired approval', async () => {
      mockUseStreamStatus.mockReturnValue(
        inactive({
          createdAt: 7000,
          status: 'aborted',
          approvalExpired: true,
          userMessageId: 'event-turn-1',
          responseMessageId: EVENT_REPLY_ID,
        }),
      );
      const invalidate = jest.fn().mockResolvedValue(undefined);
      renderUseResumeOnLoad({
        messages: [
          {
            ...buildUserMessage(CONVERSATION_ID),
            messageId: EVENT_REPLY_ID,
            isCreatedByUser: false,
            unfinished: true,
          },
        ],
        seedQueryClient: (client) => {
          client.invalidateQueries = invalidate;
        },
      });
      await settle();
      expect(invalidate).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: [QueryKeys.messages, CONVERSATION_ID] }),
      );
    });

    it('does not read a run that failed or was stopped as a missed reply', async () => {
      mockUseStreamStatus.mockReturnValue(
        inactive({
          createdAt: 7_000,
          status: 'error',
          userMessageId: 'event-turn-1',
          responseMessageId: EVENT_REPLY_ID,
        }),
      );
      const invalidate = jest.fn().mockResolvedValue(undefined);
      const { rerender } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: (client) => {
          following(WATCH)(client);
          client.invalidateQueries = invalidate;
        },
      });
      await settle();
      await beat(rerender);

      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['streamStatus', CONVERSATION_ID] });
      expect(historyReads(invalidate as unknown as jest.SpyInstance)).toBe(0);
    });

    it('reads the history before attaching to a run nobody announced', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
      const attached = () =>
        (
          observedSubmissions[observedSubmissions.length - 1] as
            | (TSubmission & { resumeStreamId?: string })
            | null
        )?.resumeStreamId;

      /** An earlier event's turn can have run and ended since this history was read, with the
       *  next one already going. Attaching now would build that run on a history missing the
       *  turn before it, and the run's end would write that hole into the cache. */
      mockUseStreamStatus.mockReturnValue(going());
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(1);
      expect(attached()).toBeUndefined();

      clock += 200;
      await land(queryClient);
      mockUseStreamStatus.mockReturnValue(going());
      rerender();
      await settle();

      expect(attached()).toBe(CONVERSATION_ID);
      expect(historyReads(invalidate)).toBe(1);
    });

    it('attaches to nothing on a history read that failed, and asks again a heartbeat later', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

      mockUseStreamStatus.mockReturnValue(going());
      await beat(rerender);
      /** The read did not come back; the pane re-renders with the history it had. */
      mockUseStreamStatus.mockReturnValue(going());
      rerender();
      await settle();
      expect(observedSubmissions[observedSubmissions.length - 1]).toBeNull();
      expect(historyReads(invalidate)).toBe(1);

      mockUseStreamStatus.mockReturnValue(going());
      await beat(rerender);
      expect(historyReads(invalidate)).toBe(2);
      expect(observedSubmissions[observedSubmissions.length - 1]).toBeNull();
    });

    it('attaches to a listed run as before, on the history that announcement refreshed', async () => {
      const observedSubmissions: Array<TSubmission | null> = [];
      mockUseStreamStatus.mockReturnValue(inactive());
      const { rerender, queryClient } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: following(WATCH),
        onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
      });
      await settle();
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

      clock += REARM_INTERVAL_MS + 1;
      mockUseActiveJobs.mockReturnValue({
        data: { activeJobIds: [CONVERSATION_ID] },
        dataUpdatedAt: 99,
      });
      mockUseStreamStatus.mockReturnValue(going());
      rerender();
      await settle();

      const attached = observedSubmissions[observedSubmissions.length - 1] as
        | (TSubmission & { resumeStreamId?: string })
        | null;
      expect(attached?.resumeStreamId).toBe(CONVERSATION_ID);
      expect(historyReads(invalidate)).toBe(1);
    });

    it('draws a finished run on arrival too, when the cached history predates it', async () => {
      mockUseStreamStatus.mockReturnValue(finished(7_000));
      const invalidate = jest.fn().mockResolvedValue(undefined);
      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedQueryClient: (client) => {
          client.invalidateQueries = invalidate;
        },
      });
      await settle();

      expect(historyReads(invalidate as unknown as jest.SpyInstance)).toBe(1);
    });
  });

  /** The real status query: only the HTTP call is replaced. */
  it.each([
    ['without the answer', []],
    ['with the part saved when the page was closed', [{ text: 'The sav', unfinished: true }]],
  ])('draws the saved answer after a history %s', async (_state, parts) => {
    jest.useFakeTimers();
    const { useStreamStatus } = jest.requireActual('~/data-provider/SSE/queries');
    mockUseStreamStatus.mockImplementation(useStreamStatus);
    const question = buildUserMessage();
    const answer = {
      ...question,
      text: 'The saved answer',
      messageId: RESPONSE_MESSAGE_ID,
      parentMessageId: USER_MESSAGE_ID,
      isCreatedByUser: false,
    };
    const early = [question, ...parts.map((part) => ({ ...answer, ...part }))];
    const key = [QueryKeys.messages, CONVERSATION_ID];
    const history = jest.fn(async () => [question, answer]);
    const get = jest
      .spyOn(request, 'get')
      .mockRejectedValueOnce(
        Object.assign(new Error('HTTP 503'), {
          response: {
            status: 503,
            data: { code: 'SERVER_NOT_READY' },
            headers: { 'retry-after': '1' },
          },
        }),
      )
      .mockResolvedValue({
        active: false,
        generationProtocolVersion: 2,
        terminalOutcome: {
          createdAt: 7_000,
          status: 'complete',
          userMessageId: USER_MESSAGE_ID,
          responseMessageId: RESPONSE_MESSAGE_ID,
        },
      });

    let client: QueryClient | undefined;
    const rows = () => client?.getQueryData<TMessage[]>(key);
    const { unmount } = renderUseResumeOnLoad({
      getMessages: rows,
      seedQueryClient: (seeded) => {
        client = seeded;
        seeded.setQueryData(key, early);
        new QueryObserver(seeded, {
          queryKey: key,
          queryFn: history,
          staleTime: Infinity,
        }).subscribe(() => undefined);
      },
    });

    await act(async () => void (await jest.advanceTimersByTimeAsync(999)));
    expect(get).toHaveBeenCalledTimes(1);
    expect(history).not.toHaveBeenCalled();
    expect(rows()).toEqual(early);

    await act(async () => void (await jest.advanceTimersByTimeAsync(50)));
    expect(get).toHaveBeenCalledTimes(2);
    expect(history).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([question, answer]);

    unmount();
    client?.clear();
    jest.useRealTimers();
  });

  /** The real history query, wired to the hook as the session wires it. */
  describe('the wait for the rest of a complete answer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const question = buildUserMessage(CONVERSATION_ID);
    const whole = {
      ...question,
      messageId: RESPONSE_MESSAGE_ID,
      parentMessageId: USER_MESSAGE_ID,
      isCreatedByUser: false,
      unfinished: false,
    };
    const early = [question, { ...whole, unfinished: true }];
    const key = [QueryKeys.messages, CONVERSATION_ID];
    const elapse = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

    const arrive = async (read: () => Promise<TMessage[]>) => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: false,
          terminalOutcome: {
            createdAt: 7_000,
            status: 'complete',
            userMessageId: USER_MESSAGE_ID,
            responseMessageId: RESPONSE_MESSAGE_ID,
          },
        },
      });
      const history = jest.fn(read);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(key, early);
      const observer = new QueryObserver(client, {
        queryKey: key,
        queryFn: history,
        staleTime: Infinity,
      });
      const rows = () => client.getQueryData<TMessage[]>(key);
      const { rerender, result, queryClient, unmount } = renderUseResumeOnLoad({
        getMessages: rows,
        seedQueryClient: (seeded) => {
          seeded.invalidateQueries = client.invalidateQueries.bind(client);
        },
      });
      const stop = observer.subscribe(({ isFetching }) =>
        act(() => rerender({ conversationId: CONVERSATION_ID, messagesLoaded: !isFetching })),
      );
      await elapse(0);
      return {
        rows,
        history,
        isPending: () => result.current,
        end: () => {
          stop();
          unmount();
          client.clear();
          queryClient.clear();
        },
      };
    };

    it('ends as soon as the read fails', async () => {
      const { history, isPending, rows, end } = await arrive(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error('HTTP 503')), 300)),
      );
      await elapse(290);
      expect(isPending()).toBe(true);
      await elapse(20);
      expect(history).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(early);
      expect(isPending()).toBe(false);
      end();
    });

    it('ends within a heartbeat when the read never answers', async () => {
      const { isPending, end } = await arrive(() => new Promise<TMessage[]>(() => undefined));
      await elapse(4_900);
      expect(isPending()).toBe(true);
      await elapse(200);
      expect(isPending()).toBe(false);
      end();
    });

    it('still takes the whole answer from a read that comes after it', async () => {
      const { isPending, rows, end } = await arrive(
        () => new Promise((resolve) => setTimeout(() => resolve([question, whole]), 8_000)),
      );
      await elapse(7_900);
      expect(rows()).toEqual(early);
      expect(isPending()).toBe(false);
      await elapse(200);
      expect(rows()).toEqual([question, whole]);
      expect(isPending()).toBe(false);
      end();
    });
  });

  /** The real history query with the app's retries, wired to the hook as the session wires it. */
  describe('a run that answers a message the history lacks', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const question = buildUserMessage(CONVERSATION_ID);
    const key = [QueryKeys.messages, CONVERSATION_ID];
    const elapse = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

    const arrive = async (read: () => Promise<TMessage[]>, early = [question]) => {
      let attached: TSubmission | null = null;
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: true,
          status: 'running',
          createdAt: 4242,
          streamId: CONVERSATION_ID,
          resumeState: {
            aggregatedContent: [],
            responseMessageId: 'next-answer',
            userMessage: {
              messageId: 'next-question',
              parentMessageId: 'answer-before-it',
              conversationId: CONVERSATION_ID,
            },
          },
        },
      });
      const history = jest.fn(read);
      const client = new QueryClient();
      client.setQueryData(key, early);
      const observer = new QueryObserver(client, {
        queryKey: key,
        queryFn: history,
        staleTime: Infinity,
      });
      const { rerender, queryClient, unmount } = renderUseResumeOnLoad({
        getMessages: () => client.getQueryData<TMessage[]>(key),
        seedQueryClient: (seeded) => {
          seeded.invalidateQueries = client.invalidateQueries.bind(client);
        },
        onSubmission: (current) => {
          attached = current;
        },
      });
      const stop = observer.subscribe(({ isFetching }) =>
        act(() => rerender({ conversationId: CONVERSATION_ID, messagesLoaded: !isFetching })),
      );
      await elapse(0);
      return {
        history,
        attached: () => attached,
        end: () => {
          stop();
          unmount();
          client.clear();
          queryClient.clear();
        },
      };
    };

    it('is attached to as soon as the read is over, though it brought the same rows', async () => {
      const { history, attached, end } = await arrive(
        () => new Promise((resolve) => setTimeout(() => resolve([question]), 300)),
      );
      await elapse(290);
      expect(attached()).toBeNull();
      await elapse(20);
      expect(attached()).toMatchObject({ resumeStreamId: CONVERSATION_ID });
      expect(history).toHaveBeenCalledTimes(1);
      end();
    });

    it('takes the whole answer along when only a part of it was loaded', async () => {
      const whole = {
        ...question,
        messageId: 'answer-before-it',
        isCreatedByUser: false,
        unfinished: false,
      };
      const { history, attached, end } = await arrive(
        async () => [question, whole],
        [question, { ...whole, unfinished: true }],
      );
      await elapse(10);
      expect(history).toHaveBeenCalledTimes(1);
      expect(attached()?.messages).toEqual([question, whole]);
      end();
    });

    it.each([
      ['fails', () => Promise.reject(new Error('HTTP 503'))],
      ['never answers', () => new Promise<TMessage[]>(() => undefined)],
    ])('is attached to within a heartbeat when the read %s', async (_state, read) => {
      const { attached, end } = await arrive(read);
      await elapse(4_900);
      expect(attached()).toBeNull();
      await elapse(200);
      expect(attached()).toMatchObject({ resumeStreamId: CONVERSATION_ID });
      end();
    });
  });

  it('does not replace a null-conversation submission when stream status matches its resume state', async () => {
    const submission = buildSubmission(null);
    const observedSubmissions: Array<TSubmission | null> = [];
    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: 'stream-1',
        resumeState: {
          aggregatedContent: [],
          responseMessageId: RESPONSE_MESSAGE_ID,
          userMessage: { messageId: USER_MESSAGE_ID },
        },
      },
    });

    renderUseResumeOnLoad({
      submission,
      messages: [],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
    expect(observedSubmissions[observedSubmissions.length - 1]).toBe(submission);
  });

  it('restores model spec icon metadata on the resumed assistant placeholder', async () => {
    const observedSubmissions: Array<TSubmission | null> = [];
    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        createdAt: 1234,
        generationProtocolVersion: 2,
        resumeState: {
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: 'Streaming...' }],
          responseMessageId: RESPONSE_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          sender: 'Spec Agent',
          iconURL: 'https://example.com/spec-icon.png',
          model: 'gpt-4.1',
          userMessage: {
            messageId: USER_MESSAGE_ID,
            parentMessageId: Constants.NO_PARENT,
            conversationId: CONVERSATION_ID,
            text: 'Hello',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [
        buildUserMessage(CONVERSATION_ID),
        {
          messageId: RESPONSE_MESSAGE_ID,
          parentMessageId: USER_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          text: '',
          isCreatedByUser: false,
          iconURL: '',
          model: '',
        } as TMessage,
      ],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSubmissions[observedSubmissions.length - 1]?.initialResponse).toEqual(
      expect.objectContaining({
        messageId: RESPONSE_MESSAGE_ID,
        sender: 'Spec Agent',
        iconURL: 'https://example.com/spec-icon.png',
        model: 'gpt-4.1',
      }),
    );
    expect(
      (
        observedSubmissions[observedSubmissions.length - 1] as TSubmission & {
          resumeGenerationCreatedAt?: number;
          resumeGenerationProtocolVersion?: number;
        }
      ).resumeGenerationCreatedAt,
    ).toBe(1234);
    expect(
      (
        observedSubmissions[observedSubmissions.length - 1] as TSubmission & {
          resumeGenerationProtocolVersion?: number;
        }
      ).resumeGenerationProtocolVersion,
    ).toBe(2);
  });

  it('reprocesses the same conversation when a stale attachment hands off to a newer epoch', async () => {
    const observedSubmissions: Array<TSubmission | null> = [];
    const staleSubmission = buildSubmission(CONVERSATION_ID);
    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        generationHandoff: true,
        generationProtocolVersion: 2,
        status: 'running',
        streamId: CONVERSATION_ID,
        createdAt: 2000,
        resumeState: {
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: 'replacement content' }],
          responseMessageId: 'replacement-response',
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: 'replacement-user',
            parentMessageId: Constants.NO_PARENT,
            conversationId: CONVERSATION_ID,
            text: 'Replacement prompt',
          },
        },
      },
    });

    const rendered = renderUseResumeOnLoad({
      submission: staleSubmission,
      messages: [buildUserMessage(CONVERSATION_ID)],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      rendered.setSubmission(null);
      await Promise.resolve();
    });

    const replacement = observedSubmissions[observedSubmissions.length - 1] as TSubmission & {
      resumeStreamId?: string;
      resumeGenerationCreatedAt?: number;
    };
    expect(replacement.resumeStreamId).toBe(CONVERSATION_ID);
    expect(replacement.resumeGenerationCreatedAt).toBe(2000);
    expect(replacement.userMessage?.messageId).toBe('replacement-user');

    await act(async () => {
      rendered.setSubmission(null);
      await Promise.resolve();
    });

    const replacementInstalls = observedSubmissions.filter(
      (candidate) =>
        (candidate as (TSubmission & { resumeGenerationCreatedAt?: number }) | null)
          ?.resumeGenerationCreatedAt === 2000,
    );
    expect(replacementInstalls).toHaveLength(1);
    expect(observedSubmissions[observedSubmissions.length - 1]).toBeNull();
  });

  it('strips the paused user/assistant rows from submission.messages (no duplicate on resume)', async () => {
    const observedSubmissions: Array<TSubmission | null> = [];
    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: 'Streaming...' }],
          responseMessageId: RESPONSE_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          sender: 'Agent',
          userMessage: {
            messageId: USER_MESSAGE_ID,
            parentMessageId: Constants.NO_PARENT,
            conversationId: CONVERSATION_ID,
            text: 'Hello',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      // The reloaded DB array already holds the paused user row + the partial
      // (unfinished) assistant row under the same ids the resume re-supplies.
      messages: [
        buildUserMessage(CONVERSATION_ID),
        {
          messageId: RESPONSE_MESSAGE_ID,
          parentMessageId: USER_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          text: '',
          isCreatedByUser: false,
          unfinished: true,
        } as TMessage,
      ],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    const submission = observedSubmissions[observedSubmissions.length - 1];
    const ids = (submission?.messages ?? []).map((m) => m.messageId);
    // Stripped from the flat array (re-supplied via the placeholders + final event)...
    expect(ids).not.toContain(USER_MESSAGE_ID);
    expect(ids).not.toContain(RESPONSE_MESSAGE_ID);
    // ...but still carried on the placeholders for re-insertion.
    expect(submission?.userMessage?.messageId).toBe(USER_MESSAGE_ID);
    expect(submission?.initialResponse?.messageId).toBe(RESPONSE_MESSAGE_ID);
  });

  it('prefers the exact active response over an older assistant sibling', async () => {
    const observedSubmissions: Array<TSubmission | null> = [];
    const userMessage = buildUserMessage(CONVERSATION_ID);
    const olderSibling = {
      messageId: 'older-sibling-response',
      parentMessageId: userMessage.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Older sibling',
      isCreatedByUser: false,
    } as TMessage;
    const activeResponse = {
      messageId: 'active-response',
      parentMessageId: userMessage.messageId,
      conversationId: CONVERSATION_ID,
      text: '',
      isCreatedByUser: false,
      unfinished: true,
    } as TMessage;

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: 'Active branch streaming' }],
          responseMessageId: activeResponse.messageId,
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: userMessage.messageId,
            parentMessageId: userMessage.parentMessageId,
            conversationId: CONVERSATION_ID,
            text: userMessage.text,
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [userMessage, olderSibling, activeResponse],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    const submission = observedSubmissions[observedSubmissions.length - 1];
    expect(submission?.initialResponse?.messageId).toBe(activeResponse.messageId);
    expect((submission?.messages ?? []).map((message) => message.messageId)).toEqual([
      olderSibling.messageId,
    ]);
  });

  it('does not claim an older sibling when resume state omits the response ID', async () => {
    const observedSubmissions: Array<TSubmission | null> = [];
    const userMessage = buildUserMessage(CONVERSATION_ID);
    const olderSibling = {
      messageId: 'older-sibling-response',
      parentMessageId: userMessage.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Older sibling',
      isCreatedByUser: false,
    } as TMessage;

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: 'Active branch streaming' }],
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: userMessage.messageId,
            parentMessageId: userMessage.parentMessageId,
            conversationId: CONVERSATION_ID,
            text: userMessage.text,
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [userMessage, olderSibling],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    const submission = observedSubmissions[observedSubmissions.length - 1];
    expect(submission?.initialResponse?.messageId).toBe(`${userMessage.messageId}_`);
    expect((submission?.messages ?? []).map((message) => message.messageId)).toEqual([
      olderSibling.messageId,
    ]);
  });

  it('restores the branch that owns a pending OAuth resume user message', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const branchOneResponse = {
      messageId: 'branch-one-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch one response',
      isCreatedByUser: false,
    } as TMessage;
    const branchOneFollowUp = buildUserMessage(CONVERSATION_ID, 'branch-one-follow-up');
    branchOneFollowUp.parentMessageId = branchOneResponse.messageId;
    const branchOneTail = {
      messageId: 'branch-one-tail',
      parentMessageId: branchOneFollowUp.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch one tail',
      isCreatedByUser: false,
    } as TMessage;
    const branchTwoResponse = {
      messageId: 'branch-two-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch two response',
      isCreatedByUser: false,
    } as TMessage;
    const observedSiblingIndexes: number[] = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          responseMessageId: 'pending-user_',
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: 'pending-user',
            parentMessageId: branchOneTail.messageId,
            conversationId: CONVERSATION_ID,
            text: 'Use OAuth tool on branch one',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, branchOneResponse, branchOneFollowUp, branchOneTail, branchTwoResponse],
      siblingIndexParentId: rootUser.messageId,
      onSiblingIndex: (siblingIndex) => observedSiblingIndexes.push(siblingIndex),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSiblingIndexes[observedSiblingIndexes.length - 1]).toBe(1);
  });

  /**
   * A manual compaction submits no user turn: the server projects the LEAF it
   * summarizes up to into the job's user-message slot, identity only
   * (`projectCompactionAnchor`). Resuming one must adopt that leaf, not
   * synthesize an empty root-parented USER row over it — the row it names is
   * usually the assistant answer, and rewriting it detaches every turn above it.
   */
  it('resumes a compaction against the anchor it summarizes up to', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const anchor = {
      messageId: 'branch-one-answer',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch one answer',
      isCreatedByUser: false,
    } as TMessage;
    const newerSibling = {
      messageId: 'branch-two-answer',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch two answer',
      isCreatedByUser: false,
    } as TMessage;
    const observedSiblingIndexes: number[] = [];
    const observedSubmissions: Array<TSubmission | null> = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          responseMessageId: `${anchor.messageId}_`,
          conversationId: CONVERSATION_ID,
          isRegenerate: true,
          userMessage: {
            messageId: anchor.messageId,
            conversationId: CONVERSATION_ID,
            text: '',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, anchor, newerSibling],
      siblingIndexParentId: rootUser.messageId,
      onSiblingIndex: (siblingIndex) => observedSiblingIndexes.push(siblingIndex),
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    const submission = observedSubmissions[observedSubmissions.length - 1];
    /** The slot keeps the anchor's own identity. */
    expect(submission?.userMessage).toEqual(
      expect.objectContaining({
        messageId: anchor.messageId,
        parentMessageId: rootUser.messageId,
        text: anchor.text,
        isCreatedByUser: false,
      }),
    );
    /** ...is marked as the anchored run it is, so no handler writes it as a row, */
    expect(submission?.compact).toBe(true);
    /** ...stays in the history the run replays, */
    expect((submission?.messages ?? []).map((message) => message.messageId)).toEqual([
      rootUser.messageId,
      anchor.messageId,
      newerSibling.messageId,
    ]);
    /** ...and the summary hangs off it. */
    expect(submission?.initialResponse?.parentMessageId).toBe(anchor.messageId);
    /** The compaction runs on the branch it was started from, not the newest. */
    expect(observedSiblingIndexes[observedSiblingIndexes.length - 1]).toBe(1);
  });

  /**
   * Compact runs on whatever leaf the branch ends with and `canCompact` does not
   * restrict that leaf's author, so the anchor is a USER message whenever the
   * branch ends in one (the `compaction-on-user-turn` scenarios cover the
   * rendered form). Recognizing the anchor by "not user-created" saw only the
   * assistant-leaf kind: this one was rebuilt as an ordinary turn, and the sync
   * path then merged the identity-only projection over the stored row, blanking
   * the prompt the user is still looking at.
   */
  it('resumes a compaction anchored on a user leaf', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const answer = {
      messageId: 'answer',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'The long answer',
      isCreatedByUser: false,
    } as TMessage;
    const userLeaf = buildUserMessage(CONVERSATION_ID, 'user-leaf');
    userLeaf.parentMessageId = answer.messageId;
    userLeaf.text = 'Compact this before I continue';
    const observedSubmissions: Array<TSubmission | null> = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          responseMessageId: `${userLeaf.messageId}_`,
          conversationId: CONVERSATION_ID,
          isRegenerate: true,
          /** `projectCompactionAnchor`: identity only, whoever wrote the leaf. */
          userMessage: {
            messageId: userLeaf.messageId,
            conversationId: CONVERSATION_ID,
            text: '',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, answer, userLeaf],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    const submission = observedSubmissions[observedSubmissions.length - 1];
    /** Marked, so no handler writes the anchor as a row... */
    expect(submission?.compact).toBe(true);
    /** ...and the leaf keeps the prompt the user actually sent. */
    expect(submission?.userMessage).toEqual(
      expect.objectContaining({
        messageId: userLeaf.messageId,
        parentMessageId: answer.messageId,
        text: 'Compact this before I continue',
        isCreatedByUser: true,
      }),
    );
    expect(submission?.initialResponse?.parentMessageId).toBe(userLeaf.messageId);
    expect((submission?.messages ?? []).map((message) => message.messageId)).toEqual([
      rootUser.messageId,
      answer.messageId,
      userLeaf.messageId,
    ]);
  });

  it('restores a compacting branch from the anchor when no response id is published yet', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const anchor = {
      messageId: 'branch-one-answer',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch one answer',
      isCreatedByUser: false,
    } as TMessage;
    const newerSibling = {
      messageId: 'branch-two-answer',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch two answer',
      isCreatedByUser: false,
    } as TMessage;
    const observedSiblingIndexes: number[] = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          conversationId: CONVERSATION_ID,
          isRegenerate: true,
          /** The anchor carries no parent, so it has to name the branch itself. */
          userMessage: {
            messageId: anchor.messageId,
            conversationId: CONVERSATION_ID,
            text: '',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, anchor, newerSibling],
      siblingIndexParentId: rootUser.messageId,
      onSiblingIndex: (siblingIndex) => observedSiblingIndexes.push(siblingIndex),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSiblingIndexes[observedSiblingIndexes.length - 1]).toBe(1);
  });

  it('restores the regenerate branch without claiming its older response', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const olderResponse = {
      messageId: 'older-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Older response',
      sender: 'Agent One',
      model: 'gpt-5',
      iconURL: 'https://example.com/agent-one.png',
      isCreatedByUser: false,
    } as TMessage;
    const newerResponse = {
      messageId: 'newer-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Newer response',
      isCreatedByUser: false,
    } as TMessage;
    const observedSiblingIndexes: number[] = [];
    const observedSubmissions: Array<TSubmission | null> = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          responseMessageId: `${olderResponse.messageId}_`,
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: rootUser.messageId,
            parentMessageId: rootUser.parentMessageId,
            conversationId: CONVERSATION_ID,
            text: rootUser.text,
          },
        },
      },
    });

    renderUseResumeOnLoad({
      // Put the unrelated sibling first: parent-only fallback would select it.
      messages: [rootUser, newerResponse, olderResponse],
      siblingIndexParentId: rootUser.messageId,
      onSiblingIndex: (siblingIndex) => observedSiblingIndexes.push(siblingIndex),
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSiblingIndexes[observedSiblingIndexes.length - 1]).toBe(0);
    const submission = observedSubmissions[observedSubmissions.length - 1];
    expect(submission?.initialResponse?.messageId).toBe(`${olderResponse.messageId}_`);
    expect(submission?.initialResponse).toEqual(
      expect.objectContaining({
        sender: olderResponse.sender,
        model: olderResponse.model,
        iconURL: olderResponse.iconURL,
      }),
    );
    expect(submission?.isRegenerate).toBe(true);
    expect((submission?.messages ?? []).map((message) => message.messageId)).toEqual([
      rootUser.messageId,
      newerResponse.messageId,
      olderResponse.messageId,
    ]);
    expect((submission?.regenerateMessages ?? []).map((message) => message.messageId)).toEqual([
      rootUser.messageId,
      newerResponse.messageId,
      olderResponse.messageId,
    ]);
  });

  it('preserves an exact-ID edited regeneration branch for early-abort rollback', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const editedResponse = {
      messageId: 'edited-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Original response before the edit',
      isCreatedByUser: false,
    } as TMessage;
    const siblingResponse = {
      messageId: 'sibling-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Unrelated sibling',
      isCreatedByUser: false,
    } as TMessage;
    const observedSubmissions: Array<TSubmission | null> = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          responseMessageId: editedResponse.messageId,
          isRegenerate: true,
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: rootUser.messageId,
            parentMessageId: rootUser.parentMessageId,
            conversationId: CONVERSATION_ID,
            text: rootUser.text,
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, siblingResponse, editedResponse],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    const submission = observedSubmissions[observedSubmissions.length - 1];
    expect(submission?.isRegenerate).toBe(true);
    expect(submission?.initialResponse?.messageId).toBe(editedResponse.messageId);
    expect(submission?.messages?.map((message) => message.messageId)).toEqual([
      rootUser.messageId,
      siblingResponse.messageId,
    ]);
    expect(submission?.regenerateMessages?.map((message) => message.messageId)).toEqual([
      rootUser.messageId,
      siblingResponse.messageId,
      editedResponse.messageId,
    ]);
  });

  describe('steer chip restore', () => {
    const staleChip: PendingSteer = {
      steerId: 'stale-1',
      text: 'applied while away',
      status: 'pending',
      createdAt: 1,
    };
    const failedChip: PendingSteer = {
      steerId: 'failed-1',
      text: 'recoverable words',
      status: 'failed',
      createdAt: 2,
    };

    function buildActiveStatus(pendingSteers?: Array<Record<string, unknown>>) {
      return {
        isSuccess: true,
        isFetching: false,
        data: {
          active: true,
          status: 'running',
          streamId: CONVERSATION_ID,
          createdAt: 1234,
          generationProtocolVersion: 2,
          resumeState: {
            runSteps: [],
            aggregatedContent: [],
            responseMessageId: RESPONSE_MESSAGE_ID,
            conversationId: CONVERSATION_ID,
            userMessage: {
              messageId: USER_MESSAGE_ID,
              parentMessageId: Constants.NO_PARENT,
              conversationId: CONVERSATION_ID,
              text: 'Hello',
            },
            ...(pendingSteers && { pendingSteers }),
          },
        },
      };
    }

    it('clears stale pending chips when the server reports no still-queued steers', async () => {
      const observedSteers: PendingSteer[][] = [];
      mockUseStreamStatus.mockReturnValue(buildActiveStatus());

      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        pendingSteers: [staleChip, failedChip],
        onPendingSteers: (steers) => observedSteers.push(steers),
      });

      await act(async () => {
        await Promise.resolve();
      });

      // Only the failed chip survives — its text is client-local and recoverable.
      expect(observedSteers[observedSteers.length - 1]).toEqual([failedChip]);
    });

    it('restores still-queued steers (with files) and drops chips absent from the server list', async () => {
      const observedSteers: PendingSteer[][] = [];
      const files = [{ file_id: 'f1', filename: 'notes.pdf', type: 'application/pdf' }];
      mockUseStreamStatus.mockReturnValue(
        buildActiveStatus([{ steerId: 'queued-1', text: 'still queued', createdAt: 5, files }]),
      );

      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        pendingSteers: [staleChip],
        onPendingSteers: (steers) => observedSteers.push(steers),
      });

      await act(async () => {
        await Promise.resolve();
      });

      expect(observedSteers[observedSteers.length - 1]).toEqual([
        {
          steerId: 'queued-1',
          text: 'still queued',
          status: 'pending',
          createdAt: 5,
          files,
          generationCreatedAt: 1234,
          generationProtocolVersion: 2,
        },
      ]);
    });

    it('seeds the pending snapshot before settling an inline applied steer', async () => {
      const observedSteers: PendingSteer[][] = [];
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: true,
          status: 'running',
          streamId: CONVERSATION_ID,
          resumeState: {
            runSteps: [],
            pendingSteers: [
              {
                steerId: 'steer-snapshot-race',
                clientSteerId: 'local-snapshot-race',
                text: 'applied at snapshot boundary',
                createdAt: 5,
              },
            ],
            aggregatedContent: [
              {
                type: ContentTypes.STEER,
                steerId: 'steer-snapshot-race',
                clientSteerId: 'local-snapshot-race',
                steer: 'applied at snapshot boundary',
              },
            ],
            responseMessageId: RESPONSE_MESSAGE_ID,
            conversationId: CONVERSATION_ID,
            userMessage: {
              messageId: USER_MESSAGE_ID,
              parentMessageId: Constants.NO_PARENT,
              conversationId: CONVERSATION_ID,
              text: 'Hello',
            },
          },
        },
      });

      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onPendingSteers: (steers) => observedSteers.push(steers),
      });

      await act(async () => {
        await Promise.resolve();
      });

      // The status snapshot and aggregated content can straddle the same apply
      // boundary. Restore-then-settle must finish with no resurrected chip.
      expect(observedSteers[observedSteers.length - 1]).toEqual([]);
    });

    it('clears stale pending chips when the run finished while away (no active job)', async () => {
      const observedSteers: PendingSteer[][] = [];
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });

      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        pendingSteers: [staleChip, failedChip],
        onPendingSteers: (steers) => observedSteers.push(steers),
      });

      await act(async () => {
        await Promise.resolve();
      });

      expect(observedSteers[observedSteers.length - 1]).toEqual([failedChip]);
    });

    it('keeps the follow-up queued when the only matching reply is an optimistic tail', async () => {
      mockUseStreamStatus.mockReturnValue({
        data: { active: false },
        isSuccess: true,
        isFetching: false,
      });
      const user = buildUserMessage(CONVERSATION_ID);
      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [
          user,
          {
            ...user,
            isCreatedByUser: false,
            parentMessageId: USER_MESSAGE_ID,
            messageId: RESPONSE_MESSAGE_ID,
            updatedAt: new Date(42).toISOString(),
          },
        ],
        fetchHistory: async () => [user],
        detachedRun: { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 41 },
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockFetchHistory).toHaveBeenCalledWith(CONVERSATION_ID);
      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('waits for the recorded reply to reach history before publishing completion', async () => {
      const user = buildUserMessage(CONVERSATION_ID);
      const reply = {
        ...user,
        messageId: RESPONSE_MESSAGE_ID,
        parentMessageId: USER_MESSAGE_ID,
        isCreatedByUser: false,
      };
      const history = [user];
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: false,
          terminalOutcome: {
            status: 'complete',
            createdAt: 41,
            userMessageId: USER_MESSAGE_ID,
            responseMessageId: RESPONSE_MESSAGE_ID,
          },
        },
      });
      let finish!: (rows: TMessage[]) => void;
      const read = new Promise<TMessage[]>((resolve) => {
        finish = resolve;
      });
      const { jotaiStore } = renderUseResumeOnLoad({
        getMessages: () => history,
        fetchHistory: () => read,
        detachedRun: { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 41 },
      });
      await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith(CONVERSATION_ID));
      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
      history.push(reply);
      await act(async () => finish(history));
      await waitFor(() =>
        expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toEqual(
          expect.objectContaining({ outcome: 'completed', responseMessageId: RESPONSE_MESSAGE_ID }),
        ),
      );
    });

    it('parks the end of a run that finished after the user left, so its queue drains', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      const completedResponse = {
        messageId: 'response-detached',
        parentMessageId: USER_MESSAGE_ID,
        conversationId: CONVERSATION_ID,
        isCreatedByUser: false,
        text: 'finished while away',
        updatedAt: new Date(42).toISOString(),
      } as TMessage;

      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID), completedResponse],
        detachedRun: { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 41 },
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toEqual(
        expect.objectContaining({
          conversationId: CONVERSATION_ID,
          outcome: 'completed',
          responseMessageId: 'response-detached',
        }),
      );
      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('keeps the detached run until a history refetch shows its response', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      let history: TMessage[] = [buildUserMessage(CONVERSATION_ID)];
      const { jotaiStore } = renderUseResumeOnLoad({
        fetchHistory: async () => {
          await Promise.resolve();
          return history;
        },
        getMessages: () => history,
        detachedRun: { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 41 },
      });
      /** The first read found no response; it is saved before the history refetch settles. */
      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).not.toBeNull();
      history = [
        ...history,
        {
          messageId: 'response-late',
          parentMessageId: USER_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          isCreatedByUser: false,
          text: 'saved after the first read',
          updatedAt: new Date(42).toISOString(),
        } as TMessage,
      ];

      await waitFor(() =>
        expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toEqual(
          expect.objectContaining({ outcome: 'completed', responseMessageId: 'response-late' }),
        ),
      );
      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('resolves a detached run from refetched history, not the response it left cached', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      const historyKey = [QueryKeys.messages, CONVERSATION_ID];
      const leftResponse = {
        messageId: 'response-detached',
        parentMessageId: USER_MESSAGE_ID,
        conversationId: CONVERSATION_ID,
        isCreatedByUser: false,
        text: 'streamed before leaving',
        updatedAt: new Date(42).toISOString(),
      } as TMessage;
      let client: QueryClient | undefined;
      const { jotaiStore } = renderUseResumeOnLoad({
        getMessages: () => client?.getQueryData<TMessage[]>(historyKey),
        detachedRun: {
          userMessageId: USER_MESSAGE_ID,
          responseMessageId: 'response-detached',
          generationCreatedAt: 41,
        },
        fetchHistory: async () => [
          buildUserMessage(CONVERSATION_ID),
          { ...leftResponse, unfinished: true },
        ],
        seedQueryClient: (queryClient) => {
          client = queryClient;
          queryClient.setQueryData(historyKey, [buildUserMessage(CONVERSATION_ID), leftResponse]);
        },
      });

      await waitFor(() =>
        expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toEqual(
          expect.objectContaining({ outcome: 'aborted' }),
        ),
      );
      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('keeps the detached run for the next visit when the history refetch fails', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      const historyKey = [QueryKeys.messages, CONVERSATION_ID];
      const queryFn = jest.fn(async (): Promise<TMessage[]> => {
        throw new Error('history unavailable');
      });
      let client: QueryClient | undefined;
      const { jotaiStore } = renderUseResumeOnLoad({
        fetchHistory: queryFn,
        getMessages: () => client?.getQueryData<TMessage[]>(historyKey),
        detachedRun: {
          userMessageId: USER_MESSAGE_ID,
          responseMessageId: 'response-detached',
          generationCreatedAt: 41,
        },
        seedQueryClient: (queryClient) => {
          client = queryClient;

          queryClient.setQueryData(historyKey, [
            buildUserMessage(CONVERSATION_ID),
            {
              messageId: 'response-detached',
              parentMessageId: USER_MESSAGE_ID,
              conversationId: CONVERSATION_ID,
              isCreatedByUser: false,
              text: 'streamed before leaving',
              updatedAt: new Date(42).toISOString(),
            } as TMessage,
          ]);
        },
      });

      await waitFor(() => expect(queryFn).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
      });
      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).not.toBeNull();
    });

    it('retires a retained marker for a run the user stopped on a later visit', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [
          buildUserMessage(CONVERSATION_ID),
          {
            messageId: 'response-detached',
            parentMessageId: USER_MESSAGE_ID,
            conversationId: CONVERSATION_ID,
            isCreatedByUser: false,
            text: 'stopped compaction settles as finished',
            unfinished: false,
            updatedAt: new Date(42).toISOString(),
          } as TMessage,
        ],
        detachedRun: { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 41 },
        seedJotai: (store) =>
          store.set(stopRequestedByConvoId(CONVERSATION_ID), { generationCreatedAt: 41 }),
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('parks a shared-queue run end with its epoch, so its admission receipt is matched', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [
          buildUserMessage(CONVERSATION_ID),
          {
            messageId: 'response-detached',
            parentMessageId: USER_MESSAGE_ID,
            conversationId: CONVERSATION_ID,
            isCreatedByUser: false,
            text: 'finished while away',
            updatedAt: new Date(42).toISOString(),
          } as TMessage,
        ],
        detachedRun: { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 41 },
        seedJotai: (store) =>
          store.set(settledQueuedTurnReceiptsByConvoId(CONVERSATION_ID), [
            { clientRequestId: 'queued-1', status: 'admitted', effectivePredecessorCreatedAt: 41 },
          ]),
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toEqual(
        expect.objectContaining({ outcome: 'completed', generationCreatedAt: 41 }),
      );
    });

    it('parks nothing for a conversation this pane never left mid-run', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });
      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [
          buildUserMessage(CONVERSATION_ID),
          {
            messageId: 'response-old',
            parentMessageId: USER_MESSAGE_ID,
            conversationId: CONVERSATION_ID,
            isCreatedByUser: false,
            text: 'history',
          } as TMessage,
        ],
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('keeps the detached run while its job is active, so a job gone before the attach still resolves', async () => {
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: true,
          status: 'running',
          createdAt: 4242,
          streamId: CONVERSATION_ID,
          resumeState: {
            aggregatedContent: [{ type: ContentTypes.TEXT, text: 'partial' }],
            responseMessageId: RESPONSE_MESSAGE_ID,
            userMessage: { messageId: USER_MESSAGE_ID, conversationId: CONVERSATION_ID },
          },
        },
      });
      const detachedRun = { userMessageId: USER_MESSAGE_ID, generationCreatedAt: 4242 };
      const { jotaiStore } = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        detachedRun,
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(jotaiStore.get(detachedRunByConvoId(CONVERSATION_ID))).toEqual(detachedRun);
      expect(jotaiStore.get(pendingRunEndByConvoId(CONVERSATION_ID))).toBeNull();
    });

    it('converts resumeState.pendingSteers to queued when inactive (expired action, unparked queue)', async () => {
      const observedSteers: PendingSteer[][] = [];
      const observedQueues: QueuedMessage[][] = [];
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: false,
          resumeState: {
            pendingSteers: [{ steerId: 'steer-unparked', text: 'still queued', createdAt: 5 }],
          },
        },
      });

      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        // Local chip carries the client-only context the server list lacks.
        pendingSteers: [
          {
            steerId: 'steer-unparked',
            text: 'still queued',
            status: 'pending',
            createdAt: 5,
            quotes: ['carried quote'],
            manualSkills: ['carried-skill'],
          },
        ],
        onPendingSteers: (steers) => observedSteers.push(steers),
        onQueuedMessages: (queued) => observedQueues.push(queued),
      });

      await act(async () => {
        await Promise.resolve();
      });

      expect(observedQueues[observedQueues.length - 1]).toEqual([
        expect.objectContaining({
          id: 'steer-unparked',
          text: 'still queued',
          quotes: ['carried quote'],
          manualSkills: ['carried-skill'],
        }),
      ]);
      expect(observedSteers[observedSteers.length - 1]).toEqual([]);
    });

    it('dedupes unrecoveredSteers against resumeState.pendingSteers by steer id', async () => {
      const observedQueues: QueuedMessage[][] = [];
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: false,
          unrecoveredSteers: [{ steerId: 'steer-dup', text: 'delivered once', createdAt: 3 }],
          resumeState: {
            pendingSteers: [
              { steerId: 'steer-dup', text: 'delivered once', createdAt: 3 },
              { steerId: 'steer-extra', text: 'second words', createdAt: 4 },
            ],
          },
        },
      });

      renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        onQueuedMessages: (queued) => observedQueues.push(queued),
      });

      await act(async () => {
        await Promise.resolve();
      });

      expect(observedQueues[observedQueues.length - 1]).toEqual([
        expect.objectContaining({ id: 'steer-dup', text: 'delivered once' }),
        expect.objectContaining({ id: 'steer-extra', text: 'second words' }),
      ]);
    });

    it('keeps a delivery-uncertain row on error/aborted terminalOutcome when unsaved, and prunes on complete or saved history', async () => {
      const uncertain: QueuedMessage = {
        id: 'q-uncertain-term',
        text: 'unsaved turn text',
        createdAt: 1,
        needsExplicitSend: true,
        deliveryUncertain: true,
        clientRequestId: 'req-term-1',
        sentMessageIds: ['u-term-1'],
      };

      for (const status of ['error', 'aborted'] as const) {
        mockUseStreamStatus.mockReturnValue({
          isSuccess: true,
          isFetching: false,
          data: {
            active: false,
            generationProtocolVersion: 2,
            terminalOutcome: {
              createdAt: 100,
              status,
              userMessageId: 'u-term-1',
              responseMessageId: 'r-term-1',
              clientRequestId: 'req-term-1',
            },
          },
        });
        const { jotaiStore, unmount } = renderUseResumeOnLoad({
          messages: [buildUserMessage(CONVERSATION_ID)],
          seedJotai: (s) => s.set(queuedMessagesByConvoId(CONVERSATION_ID), [uncertain]),
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(jotaiStore.get(queuedMessagesByConvoId(CONVERSATION_ID))).toEqual([uncertain]);
        unmount();
      }

      // When history confirms the user message was saved, even an aborted outcome prunes it.
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: false,
          generationProtocolVersion: 2,
          terminalOutcome: {
            createdAt: 100,
            status: 'aborted',
            userMessageId: 'u-term-1',
            responseMessageId: 'r-term-1',
            clientRequestId: 'req-term-1',
          },
        },
      });
      const savedRun = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID, 'u-term-1')],
        seedJotai: (s) => s.set(queuedMessagesByConvoId(CONVERSATION_ID), [uncertain]),
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(savedRun.jotaiStore.get(queuedMessagesByConvoId(CONVERSATION_ID))).toEqual([]);
      savedRun.unmount();

      // A completed terminalOutcome prunes it even before messages include the turn.
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: {
          active: false,
          generationProtocolVersion: 2,
          terminalOutcome: {
            createdAt: 100,
            status: 'complete',
            userMessageId: 'u-term-1',
            responseMessageId: 'r-term-1',
            clientRequestId: 'req-term-1',
          },
        },
      });
      const completedRun = renderUseResumeOnLoad({
        messages: [buildUserMessage(CONVERSATION_ID)],
        seedJotai: (s) => s.set(queuedMessagesByConvoId(CONVERSATION_ID), [uncertain]),
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(completedRun.jotaiStore.get(queuedMessagesByConvoId(CONVERSATION_ID))).toEqual([]);
    });
  });
});
