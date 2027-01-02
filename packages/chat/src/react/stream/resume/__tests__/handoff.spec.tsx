/**
 * @jest-environment jsdom
 */
import { useEffect, useMemo, useState } from 'react';
import { Constants } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider, useAtomValue, useSetAtom } from 'jotai';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type {
  ChatEvent,
  TConversation,
  TMessage,
  TSubmission,
  ChatTransport,
  ChatStreamRequest,
  ChatStreamConnection,
  ChatTransportOptions,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ResumableHost, StreamStatusResponse } from '../../../../core';
import type { ChatHost, ChatMessageCache } from '../../../chat/host';
import type { SteerHost } from '../../../steer/host';
import type { StreamHost } from '../../host';
import {
  ResumableRun,
  mountSubmission,
  releaseSubmission,
  attachResumableStream,
} from '../../../../core';
import { isSubmittingFamily, submissionByIndex } from '../../../submission';
import { activeGenerationCreatedAtByConvoId } from '../../../steer/atoms';
import { createHost } from '../../../../core/__fixtures__/resumable';
import { showStopButtonByIndex } from '../../../generation';
import { SteerHostProvider } from '../../../steer/host';
import { ChatHostProvider } from '../../../chat/host';
import { StreamHostProvider } from '../../host';
import { useSteerState } from '../../steer';
import { useResumeOnLoad } from '../load';

const SAVED_ID = 'convo-saved-1';

type StreamConnection = {
  url: string;
  emit: (event: ChatEvent) => void;
  signal?: AbortSignal;
};

function setupNewChatPane(initial?: StreamStatusResponse) {
  const route = initial?.streamId ?? String(Constants.NEW_CONVO);
  let loaded = true;
  const jotaiStore = createStore();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const connections: StreamConnection[] = [];
  const fetchStatus = jest.fn<Promise<StreamStatusResponse>, [string]>();
  if (initial) fetchStatus.mockResolvedValueOnce(initial);
  const startStream = jest.fn();
  const finalHandler = jest.fn();
  let messages: TMessage[] = [];
  let setPaneConversation!: React.Dispatch<React.SetStateAction<TConversation | null>>;

  const transport: ChatTransport = {
    send: async () => ({ closed: false }),
    reconnectToStream: (
      request: ChatStreamRequest,
      callbacks: ChatTransportOptions,
    ): ChatStreamConnection => {
      const conn: StreamConnection = {
        url: request.url,
        signal: callbacks.signal,
        emit: (event) => {
          if (!callbacks.signal?.aborted) {
            callbacks.onEvent(event);
          }
        },
      };
      connections.push(conn);
      return {
        closed: false,
      };
    },
  };

  const messageCache: ChatMessageCache = {
    read: () => messages,
    write: (_key, next) => {
      messages = next;
    },
    subscribe: () => () => undefined,
    revision: () => 0,
    refetchMessages: () => undefined,
    refetchActiveJobs: () => undefined,
    refetchStreamStatus: (id) => {
      void queryClient.invalidateQueries({ queryKey: ['streamStatus', id] });
    },
    invalidateMessages: () => undefined,
    messagesUpdatedAt: () => Date.now(),
    reloadMessages: async () => messages,
    readQueuedTurns: () => undefined,
  };

  const chatHost = {
    useMessageCache: () => messageCache,
  } as unknown as ChatHost;

  const steerHost = {
    useFileMap: () => undefined,
    useFetchStreamStatus: () => fetchStatus,
    useSettings: () => ({}),
    useQueuedTurns: () => undefined,
  } as unknown as SteerHost;

  function Pane({ routeConversationId }: { routeConversationId: string }) {
    const [conversation, setConversation] = useState<TConversation | null>(
      () => ({ conversationId: route, endpoint: 'agents' }) as TConversation,
    );
    setPaneConversation = setConversation;

    const streamHost = useMemo<StreamHost>(
      () =>
        ({
          useResumeSettings: () => ({
            configLoaded: true,
            retentionMode: undefined,
            conversation,
          }),
          useStreamStatus: (conversationId: string | undefined, enabled = true, visit?: string) => {
            const key = ['streamStatus', conversationId || ''];
            return useQuery({
              queryKey: visit ? [...key, visit] : key,
              queryFn: () => fetchStatus(conversationId!),
              enabled: !!conversationId && enabled,
              staleTime: 1_000,
              retry: false,
            });
          },
          useActiveJobs: () => ({ data: { activeJobIds: [] }, dataUpdatedAt: 0 }),
          extendActiveJobsGrace: () => undefined,
          useQueuedTurnReceipts: () => ({ data: undefined, dataUpdatedAt: 0 }),
        }) as unknown as StreamHost,
      [conversation],
    );

    return (
      <StreamHostProvider host={streamHost}>
        <PaneHooks
          routeConversationId={routeConversationId}
          conversation={conversation}
          setConversation={setConversation}
        />
      </StreamHostProvider>
    );
  }

  let run!: ResumableRun;
  function PaneHooks({
    routeConversationId,
    setConversation,
  }: {
    routeConversationId: string;
    conversation: TConversation | null;
    setConversation: React.Dispatch<React.SetStateAction<TConversation | null>>;
  }) {
    const [resumableRun] = useState(() => new ResumableRun());
    run = resumableRun;
    const submission = useAtomValue(submissionByIndex(0));
    const setSubmission = useSetAtom(submissionByIndex(0));
    const setIsSubmitting = useSetAtom(isSubmittingFamily(0));
    const setShowStopButton = useSetAtom(showStopButtonByIndex(0));
    const { updateActiveGenerationCreatedAt } = useSteerState();

    const host = useMemo<ResumableHost>(() => {
      const base = createHost(fetchStatus);
      return {
        ...base,
        start: async () => startStream(),
        stream: transport,
        subscribe: (next) => attachResumableStream(resumableRun, host, next),
        cache: {
          ...base.cache,
          setStreamStatus: (id, status) => {
            queryClient.setQueryData(['streamStatus', id], status);
          },
          removeStreamStatus: (id) => {
            queryClient.removeQueries({ queryKey: ['streamStatus', id] });
          },
          invalidateStreamStatus: (id) => {
            void queryClient.invalidateQueries({ queryKey: ['streamStatus', id] });
          },
          addOptimisticConversation: (id, sub) => ({
            ...sub,
            conversation: { ...sub.conversation, conversationId: id },
            userMessage: { ...sub.userMessage, conversationId: id },
            initialResponse: sub.initialResponse
              ? { ...sub.initialResponse, conversationId: id }
              : sub.initialResponse,
          }),
        },
        pane: {
          ...base.pane,
          setIsSubmitting,
          setShowStopButton,
          setSubmission,
          setGenerationEpoch: (id, next, expected, version) =>
            updateActiveGenerationCreatedAt(id, next, expected, version),
          updateConversation: setConversation,
          setConversation,
        },
        messages: {
          get: () => messages,
          set: (next) => {
            messages = next;
          },
        },
        events: {
          ...base.events,
          createdHandler: (data, sub) => {
            messages = [
              ...(sub.messages ?? []),
              sub.userMessage,
              {
                ...(sub.initialResponse as TMessage),
                messageId: `${sub.userMessage.messageId}_`,
                parentMessageId: sub.userMessage.messageId,
                conversationId: data.message?.conversationId ?? sub.userMessage.conversationId,
              } as TMessage,
            ];
            setConversation((prev) => ({
              ...(prev as TConversation),
              conversationId: data.message?.conversationId ?? sub.userMessage.conversationId,
            }));
          },
          finalHandler: (data, sub) => {
            finalHandler(data, sub);
            if (data.requestMessage && data.responseMessage) {
              messages = [
                ...(sub.messages ?? []),
                data.requestMessage as TMessage,
                data.responseMessage as TMessage,
              ];
            }
            setShowStopButton(false);
            setIsSubmitting(false);
          },
        },
      };
    }, [
      resumableRun,
      setConversation,
      setIsSubmitting,
      setShowStopButton,
      setSubmission,
      updateActiveGenerationCreatedAt,
    ]);

    const getMessages = useMemo(() => () => messages, []);
    useResumeOnLoad(routeConversationId, getMessages, 0, loaded);

    useEffect(() => {
      if (!submission || Object.keys(submission).length === 0) {
        releaseSubmission(resumableRun, host);
        return;
      }
      return mountSubmission(resumableRun, host, submission);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [submission]);

    return null;
  }

  const wrapper = ({
    children,
    routeConversationId,
  }: {
    children?: ReactNode;
    routeConversationId: string;
  }) => (
    <QueryClientProvider client={queryClient}>
      <Provider store={jotaiStore}>
        <SteerHostProvider host={steerHost}>
          <ChatHostProvider host={chatHost}>
            <Pane routeConversationId={routeConversationId} />
            {children}
          </ChatHostProvider>
        </SteerHostProvider>
      </Provider>
    </QueryClientProvider>
  );

  const hook = renderHook(
    () => ({
      isSubmitting: useAtomValue(isSubmittingFamily(0)),
      showStopButton: useAtomValue(showStopButtonByIndex(0)),
      submission: useAtomValue(submissionByIndex(0)),
      newEpoch: useAtomValue(activeGenerationCreatedAtByConvoId(Constants.NEW_CONVO)),
    }),
    {
      initialProps: { routeConversationId: String(Constants.NEW_CONVO) },
      wrapper: ({ children }) => wrapper({ children, routeConversationId: route }),
    },
  );

  return {
    jotaiStore,
    queryClient,
    connections,
    fetchStatus,
    startStream,
    finalHandler,
    getMessages: () => messages,
    setPaneConversation: (next: TConversation | null) => setPaneConversation(next),
    setLoaded: (ready: boolean) => {
      loaded = ready;
      hook.rerender();
    },
    getRun: () => run,
    hook,
  };
}

describe('new-chat replacement generation handoff', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('attaches to a promoted follow-up after first-turn FINAL while the route stays on new', async () => {
    const ctx = setupNewChatPane();
    ctx.startStream.mockResolvedValue({
      streamId: SAVED_ID,
      status: 'started',
      generationCreatedAt: 1000,
      generationProtocolVersion: 2,
    });

    const firstTurn: TSubmission = {
      messages: [],
      isTemporary: false,
      endpointOption: { endpoint: 'agents' },
      conversation: { conversationId: Constants.NEW_CONVO, endpoint: 'agents' },
      userMessage: {
        messageId: 'u-1',
        parentMessageId: Constants.NO_PARENT,
        conversationId: Constants.NEW_CONVO,
        text: 'Write a long essay',
        isCreatedByUser: true,
      },
      initialResponse: {
        messageId: 'u-1_',
        parentMessageId: 'u-1',
        conversationId: Constants.NEW_CONVO,
        text: '',
        isCreatedByUser: false,
      },
    } as unknown as TSubmission;

    act(() => {
      ctx.jotaiStore.set(submissionByIndex(0), firstTurn);
    });

    await waitFor(() => expect(ctx.connections).toHaveLength(1));
    expect(ctx.connections[0].url).toContain(`stream/${SAVED_ID}`);

    act(() => {
      ctx.connections[0].emit({
        type: 'created',
        data: {
          created: true,
          message: {
            messageId: 'u-1',
            parentMessageId: Constants.NO_PARENT,
            conversationId: SAVED_ID,
            text: 'Write a long essay',
            isCreatedByUser: true,
          } as TMessage,
        },
      });
    });

    const followupStatus: StreamStatusResponse = {
      active: true,
      status: 'running',
      streamId: SAVED_ID,
      createdAt: 2000,
      generationProtocolVersion: 2,
      resumeState: {
        conversationId: SAVED_ID,
        runSteps: [],
        aggregatedContent: [{ type: 'text', text: 'Three sentence summary.' }],
        responseMessageId: 'r-2',
        pendingSteers: [],
        userMessage: {
          messageId: 'u-2',
          parentMessageId: 'r-1',
          conversationId: SAVED_ID,
          text: 'Summarize that in three sentences.',
        },
      },
    };
    ctx.fetchStatus.mockResolvedValueOnce(followupStatus);

    await act(async () => {
      ctx.connections[0].emit({
        type: 'final',
        data: {
          final: true,
          conversation: { conversationId: SAVED_ID } as TConversation,
          requestMessage: {
            messageId: 'u-1',
            parentMessageId: Constants.NO_PARENT,
            conversationId: SAVED_ID,
            text: 'Write a long essay',
            isCreatedByUser: true,
          } as TMessage,
          responseMessage: {
            messageId: 'r-1',
            parentMessageId: 'u-1',
            conversationId: SAVED_ID,
            text: 'Long essay body.',
            isCreatedByUser: false,
          } as TMessage,
        },
      });
    });

    await waitFor(() => expect(ctx.connections).toHaveLength(2));
    expect(ctx.connections[1].url).toContain('resume=true');
    expect(ctx.connections[1].url).toContain('generationCreatedAt=2000');
    /** The first run streamed no text, so its final frame alone holds the answer. */
    const rows = () => ctx.getMessages().map(({ messageId, text }) => [messageId, text]);
    expect(rows()).toEqual([
      ['u-1', 'Write a long essay'],
      ['r-1', 'Long essay body.'],
    ]);

    ctx.fetchStatus.mockResolvedValueOnce({
      active: false,
      status: 'complete',
      streamId: SAVED_ID,
      createdAt: 2000,
      generationProtocolVersion: 2,
    });

    await act(async () => {
      ctx.connections[1].emit({
        type: 'sync',
        data: {
          sync: true,
          resumeState: followupStatus.resumeState!,
          pendingEvents: [],
        },
      });
      ctx.connections[1].emit({
        type: 'final',
        data: {
          final: true,
          conversation: { conversationId: SAVED_ID } as TConversation,
          requestMessage: {
            messageId: 'u-2',
            parentMessageId: 'r-1',
            conversationId: SAVED_ID,
            text: 'Summarize that in three sentences.',
            isCreatedByUser: true,
          } as TMessage,
          responseMessage: {
            messageId: 'r-2',
            parentMessageId: 'u-2',
            conversationId: SAVED_ID,
            text: 'Three sentence summary.',
            isCreatedByUser: false,
          } as TMessage,
        },
      });
    });

    await waitFor(() => expect(ctx.hook.result.current.isSubmitting).toBe(false));
    expect(ctx.hook.result.current.showStopButton).toBe(false);
    expect(rows()).toEqual([
      ['u-1', 'Write a long essay'],
      ['r-1', 'Long essay body.'],
      ['u-2', 'Summarize that in three sentences.'],
      ['r-2', 'Three sentence summary.'],
    ]);
    expect(ctx.finalHandler).toHaveBeenCalledTimes(1);
  });

  it('adopts the saved conversation id on pre-CREATED handoff and handles chained handoffs on new', async () => {
    const ctx = setupNewChatPane();
    ctx.startStream.mockResolvedValue({
      streamId: SAVED_ID,
      status: 'started',
      generationCreatedAt: 1000,
      generationProtocolVersion: 2,
    });

    const firstTurn: TSubmission = {
      messages: [],
      isTemporary: false,
      endpointOption: { endpoint: 'agents' },
      conversation: { conversationId: Constants.NEW_CONVO, endpoint: 'agents' },
      userMessage: {
        messageId: 'u-1',
        parentMessageId: Constants.NO_PARENT,
        conversationId: Constants.NEW_CONVO,
        text: 'First prompt',
        isCreatedByUser: true,
      },
      initialResponse: {
        messageId: 'u-1_',
        parentMessageId: 'u-1',
        conversationId: Constants.NEW_CONVO,
        text: '',
        isCreatedByUser: false,
      },
    } as unknown as TSubmission;

    act(() => {
      ctx.jotaiStore.set(submissionByIndex(0), firstTurn);
    });
    await waitFor(() => expect(ctx.connections).toHaveLength(1));

    // Hand off before CREATED ever arrived (conversation state still holds NEW_CONVO).
    ctx.fetchStatus.mockResolvedValueOnce({
      active: true,
      status: 'running',
      streamId: SAVED_ID,
      createdAt: 2000,
      generationProtocolVersion: 2,
      resumeState: {
        conversationId: SAVED_ID,
        runSteps: [],
        aggregatedContent: [{ type: 'text', text: 'Second turn' }],
        responseMessageId: 'r-2',
        pendingSteers: [],
        userMessage: {
          messageId: 'u-2',
          parentMessageId: 'r-1',
          conversationId: SAVED_ID,
          text: 'Follow-up 1',
        },
      },
    });

    await act(async () => {
      ctx.connections[0].emit({ type: 'error', status: 409 });
    });

    await waitFor(() => expect(ctx.connections).toHaveLength(2));
    expect(ctx.connections[1].url).toContain('generationCreatedAt=2000');

    // Chain another handoff while still on the new route.
    ctx.fetchStatus.mockResolvedValueOnce({
      active: true,
      status: 'running',
      streamId: SAVED_ID,
      createdAt: 3000,
      generationProtocolVersion: 2,
      resumeState: {
        conversationId: SAVED_ID,
        runSteps: [],
        aggregatedContent: [{ type: 'text', text: 'Third turn' }],
        responseMessageId: 'r-3',
        pendingSteers: [],
        userMessage: {
          messageId: 'u-3',
          parentMessageId: 'r-2',
          conversationId: SAVED_ID,
          text: 'Follow-up 2',
        },
      },
    });

    await act(async () => {
      ctx.connections[1].emit({ type: 'error', status: 409 });
    });

    await waitFor(() => expect(ctx.connections).toHaveLength(3));
    expect(ctx.connections[2].url).toContain('generationCreatedAt=3000');
  });

  it.each([
    { createdAt: 3000, status: 'receipt' },
    { createdAt: 4000, status: 'receipt' },
    { createdAt: 3000, status: 'complete' },
    { createdAt: 4000, status: 'complete' },
    { createdAt: 3000, status: 'aborted' },
    { createdAt: 3000, status: 'error' },
  ] as const)(
    'releases a handoff overtaken by $status for generation $createdAt during history load',
    async ({ createdAt, status }) => {
      const active: StreamStatusResponse = {
        active: true,
        status: 'running',
        streamId: SAVED_ID,
        createdAt: 2000,
        generationProtocolVersion: 2,
      };
      const ctx = setupNewChatPane(active);
      ctx.fetchStatus.mockResolvedValue({ ...active, createdAt: 3000 });
      await waitFor(() => expect(ctx.connections[0]?.url).toContain('generationCreatedAt=2000'));
      act(() => ctx.setLoaded(false));
      await act(async () => ctx.connections[0].emit({ type: 'error', status: 409 }));
      const epoch = activeGenerationCreatedAtByConvoId(SAVED_ID);
      expect(ctx.jotaiStore.get(epoch)).toBe(3000);
      expect(ctx.hook.result.current.submission).toBeNull();
      expect(ctx.hook.result.current.showStopButton).toBe(true);

      const finish = (at: number): StreamStatusResponse => {
        if (status !== 'receipt') {
          return { active: false, generationProtocolVersion: 2, createdAt: at, status };
        }
        return {
          active: false,
          generationProtocolVersion: 2,
          terminalOutcome: {
            createdAt: at,
            status: 'complete',
            userMessageId: 'u',
            responseMessageId: 'r',
          },
        };
      };
      const inconclusive: StreamStatusResponse[] = [
        finish(2000),
        { active: false, generationProtocolVersion: 2 },
        { active: false, generationProtocolVersion: 1, createdAt, status: 'complete' },
        { active: false, generationProtocolVersion: 2, createdAt, status: 'requires_action' },
      ];
      if (createdAt > 3000) {
        for (const snapshot of inconclusive) {
          act(() => {
            ctx.queryClient.setQueryData(['streamStatus', SAVED_ID], snapshot);
            ctx.setLoaded(true);
          });
          expect(ctx.hook.result.current.showStopButton).toBe(true);
        }
      }
      expect(ctx.jotaiStore.get(epoch)).toBe(3000);
      expect(ctx.hook.result.current.isSubmitting).toBe(true);
      await act(async () => {
        ctx.queryClient.setQueryData(['streamStatus', SAVED_ID], finish(createdAt));
        ctx.setLoaded(true);
      });
      await waitFor(() => expect(ctx.hook.result.current.isSubmitting).toBe(false));
      expect(ctx.hook.result.current.showStopButton).toBe(false);
      expect(ctx.jotaiStore.get(epoch)).toBeNull();
      expect(ctx.connections).toHaveLength(1);
    },
  );

  it('frees the pane when the run it attached to was replaced by one that is already over', async () => {
    const ctx = setupNewChatPane();
    const status = (createdAt: number, active: boolean): StreamStatusResponse => ({
      active,
      status: active ? 'running' : 'complete',
      streamId: SAVED_ID,
      createdAt,
      generationProtocolVersion: 2,
    });
    ctx.startStream.mockResolvedValue({
      streamId: SAVED_ID,
      status: 'started',
      generationCreatedAt: 1000,
      generationProtocolVersion: 2,
    });
    act(() => {
      ctx.jotaiStore.set(submissionByIndex(0), {
        messages: [],
        endpointOption: { endpoint: 'agents' },
        conversation: { conversationId: Constants.NEW_CONVO, endpoint: 'agents' },
        userMessage: { messageId: 'u-1', text: 'First', isCreatedByUser: true },
        initialResponse: { messageId: 'u-1_', parentMessageId: 'u-1', text: '' },
      } as unknown as TSubmission);
    });
    await waitFor(() => expect(ctx.connections).toHaveLength(1));

    /** The first queued message is running when the pane looks, and over when it attaches. */
    ctx.fetchStatus.mockResolvedValueOnce(status(2000, true));
    await act(async () => ctx.connections[0].emit({ type: 'error', status: 409 }));
    await waitFor(() => expect(ctx.connections).toHaveLength(2));
    expect(ctx.hook.result.current.isSubmitting).toBe(true);

    ctx.fetchStatus.mockResolvedValue(status(3000, false));
    await act(async () => ctx.connections[1].emit({ type: 'error', status: 409 }));

    await waitFor(() => expect(ctx.hook.result.current.isSubmitting).toBe(false));
    expect(ctx.hook.result.current.showStopButton).toBe(false);
    expect(ctx.hook.result.current.submission).toBeNull();
    const cached = ctx.queryClient.getQueryData<StreamStatusResponse>(['streamStatus', SAVED_ID]);
    expect(cached?.active).not.toBe(true);
    expect(ctx.connections).toHaveLength(2);
  });

  it('does not attach a stale conversation when the route is new and the pane is not submitting', async () => {
    const ctx = setupNewChatPane();
    ctx.queryClient.setQueryData(['streamStatus', SAVED_ID], {
      active: true,
      status: 'running',
      streamId: SAVED_ID,
      createdAt: 2000,
      generationProtocolVersion: 2,
      generationHandoff: true,
      resumeState: {
        conversationId: SAVED_ID,
        runSteps: [],
        aggregatedContent: [{ type: 'text', text: 'Departed run' }],
        responseMessageId: 'r-2',
        pendingSteers: [],
        userMessage: {
          messageId: 'u-2',
          parentMessageId: 'r-1',
          conversationId: SAVED_ID,
          text: 'Departed prompt',
        },
      },
    });

    act(() => {
      ctx.jotaiStore.set(activeGenerationCreatedAtByConvoId(SAVED_ID), 2000);
      ctx.jotaiStore.set(activeGenerationCreatedAtByConvoId(Constants.NEW_CONVO), 2000);
      ctx.setPaneConversation({ conversationId: SAVED_ID, endpoint: 'agents' } as TConversation);
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(ctx.hook.result.current.submission).toBeNull();
    expect(ctx.connections).toHaveLength(0);
  });

  it('reports resuming while reload status check is in flight or active, then clears when idle or failed', async () => {
    const jotaiStore = createStore();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveStatus!: (value: StreamStatusResponse) => void;
    let rejectStatus!: (error: Error) => void;
    let statusPromise = new Promise<StreamStatusResponse>((resolve, reject) => {
      resolveStatus = resolve;
      rejectStatus = reject;
    });
    const fetchStatus = jest.fn(() => statusPromise);
    const messageCache: ChatMessageCache = {
      read: () => [],
      write: () => undefined,
      subscribe: () => () => undefined,
      revision: () => 0,
      refetchMessages: () => undefined,
      refetchActiveJobs: () => undefined,
      refetchStreamStatus: () => undefined,
      invalidateMessages: () => undefined,
      messagesUpdatedAt: () => Date.now(),
      reloadMessages: async () => [],
      readQueuedTurns: () => undefined,
    };
    const chatHost = { useMessageCache: () => messageCache } as unknown as ChatHost;
    const steerHost = {
      useFileMap: () => undefined,
      useFetchStreamStatus: () => fetchStatus,
      useSettings: () => ({}),
      useQueuedTurns: () => undefined,
    } as unknown as SteerHost;
    const streamHost = {
      useResumeSettings: () => ({
        configLoaded: true,
        conversation: { conversationId: SAVED_ID, endpoint: 'agents' } as TConversation,
      }),
      useStreamStatus: (id: string | undefined, enabled: boolean) =>
        useQuery({
          queryKey: ['streamStatus', id],
          queryFn: () => fetchStatus(),
          enabled: Boolean(id) && enabled,
          retry: false,
        }),
      useQueuedTurnReceipts: () => ({ data: undefined, dataUpdatedAt: 0 }),
      useActiveJobs: () => ({ data: { activeJobIds: [] }, dataUpdatedAt: 0 }),
      extendActiveJobsGrace: () => undefined,
    } as unknown as StreamHost;

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <Provider store={jotaiStore}>
          <ChatHostProvider host={chatHost}>
            <SteerHostProvider host={steerHost}>
              <StreamHostProvider host={streamHost}>{children}</StreamHostProvider>
            </SteerHostProvider>
          </ChatHostProvider>
        </Provider>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useResumeOnLoad(id, () => [], 0, true),
      { initialProps: { id: SAVED_ID }, wrapper },
    );

    expect(result.current).toBe(true);

    await act(async () => {
      resolveStatus({ active: false });
      await statusPromise;
    });
    await waitFor(() => expect(result.current).toBe(false));

    statusPromise = new Promise<StreamStatusResponse>((resolve, reject) => {
      resolveStatus = resolve;
      rejectStatus = reject;
    });
    rerender({ id: 'convo-saved-2' });
    expect(result.current).toBe(true);

    await act(async () => {
      rejectStatus(new Error('network down'));
      await statusPromise.catch(() => undefined);
    });
    await waitFor(() => expect(result.current).toBe(false));

    // Active run attached on reload, then cleared via reconcile/404 while cached status still says active.
    statusPromise = new Promise<StreamStatusResponse>((resolve, reject) => {
      resolveStatus = resolve;
      rejectStatus = reject;
    });
    rerender({ id: 'convo-saved-3' });
    expect(result.current).toBe(true);

    await act(async () => {
      resolveStatus({
        active: true,
        status: 'running',
        streamId: 'convo-saved-3',
        createdAt: 4000,
        generationProtocolVersion: 2,
      });
      await statusPromise;
    });
    await waitFor(() => expect(jotaiStore.get(submissionByIndex(0))).not.toBeNull());
    expect(result.current).toBe(true);

    // Simulate reconcile/404 clearing submission and epoch without rewriting cached streamStatus.
    act(() => {
      jotaiStore.set(submissionByIndex(0), null);
      jotaiStore.set(activeGenerationCreatedAtByConvoId('convo-saved-3'), null);
    });
    await waitFor(() => expect(result.current).toBe(false));
  });
});
