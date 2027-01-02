import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { useAtomValue, getDefaultStore } from 'jotai';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { useResumeOnLoad } from '@librechat/chat/react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useChat, resumeRequestsAtom } from '@librechat/chat/react';
import { useChatHelpers, useResumableSSE } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { Tools, QueryKeys, ContentTypes, EModelEndpoint, request } from 'librechat-data-provider';
import {
  activeGenerationCreatedAtByConvoId,
  activeGenerationProtocolVersionByConvoId,
  queuedMessagesByConvoId,
  pendingSteersByConvoId,
  getReasoningStateKey,
  resetSteerFamilies,
  submissionByIndex,
  clearSubmissions,
  resetQueueFamilies,
  useSteerReclaim,
  useSteerEscalate,
  clearHeldSends,
  heldSendFamily,
  useSteering,
} from '@librechat/chat/react';
import type {
  TEnqueueAgentQueuedTurnRequest,
  TAgentQueuedTurnReceipt,
  TSubmission,
  TConversation,
  ChatTransportOptions,
  ChatTransportRequest,
} from 'librechat-data-provider';
import type { PendingSteer } from '@librechat/chat';
import type { MutableSnapshot } from 'recoil';
import type { StreamStatusResponse } from '~/data-provider';
import type { ChatContract } from '~/hooks/Chat/contract';
import type { Transport } from '~/hooks/Chat/contract';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { usePaneConversation, usePaneConversationState } from '~/routes/ChatSettings';
import { ChatTransportContext } from '~/Providers/ChatTransportContext';
import { ChatContext, useChatContext } from '~/Providers/ChatContext';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import { StreamHostTestProvider } from 'test/streamHost';
import { SteerHostTestProvider } from 'test/steerHost';
import { ChatHostTestProvider } from 'test/chatHost';
import store from '~/store';

jest.mock('~/hooks/AuthContext', () => {
  const { createContext } = jest.requireActual('react');
  return {
    AuthContext: createContext(undefined),
    useAuthContext: () => ({ token: 'test-token', isAuthenticated: true }),
  };
});

type StreamCall = { url: string; options: ChatTransportOptions };

/**
 * A transport that records every request and answers from the test, standing in for the
 * network at the contract boundary. `streams` and `sends` keep each connection's options, so a
 * test can push events through `onEvent` or watch its `signal`.
 */
function createFakeTransport(overrides: Partial<Transport> = {}) {
  const streams: StreamCall[] = [];
  const sends: (ChatTransportRequest & { options: ChatTransportOptions })[] = [];
  const transport: Transport = {
    stream: jest.fn(() => ({
      send: (request, options) => {
        sends.push({ ...request, options });
      },
      reconnectToStream: (request, options) => {
        streams.push({ url: request.url, options });
        return { closed: false };
      },
    })),
    start: jest.fn(async () => ({
      streamId: 'convo-1',
      conversationId: 'convo-1',
      generationCreatedAt: 1000,
      generationProtocolVersion: 2,
    })),
    abort: jest.fn(async () => ({ success: true })),
    steer: jest.fn(),
    cancelSteer: jest.fn(),
    armSteer: jest.fn(),
    listQueued: jest.fn(async () => []),
    enqueue: jest.fn(),
    cancelQueued: jest.fn(),
    ...overrides,
  };
  return { transport, streams, sends };
}

const chatSettings = {
  ...defaultChatSettings,
  usePaneConversation,
  usePaneConversationState,
  auth: { token: 'test-token', isAuthenticated: true },
};

function createWrapper(
  transport: Transport,
  seed?: (state: MutableSnapshot) => void,
  seedCache?: (queryClient: QueryClient) => void,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  /** The composer's user-key check is not gated by `queriesEnabled`; answer it from cache. */
  queryClient.setQueryData([QueryKeys.name, 'agents'], { expiresAt: '' });
  seedCache?.(queryClient);
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RecoilRoot
            initializeState={(state) => {
              state.set(store.queriesEnabled, false);
              seed?.(state);
            }}
          >
            <SteerHostTestProvider>
              <ChatHostTestProvider>
                <StreamHostTestProvider>
                  <ChatSettingsContext.Provider value={chatSettings}>
                    <ChatTransportContext.Provider value={transport}>
                      {children}
                    </ChatTransportContext.Provider>
                  </ChatSettingsContext.Provider>
                </StreamHostTestProvider>
              </ChatHostTestProvider>
            </SteerHostTestProvider>
          </RecoilRoot>
        </QueryClientProvider>
      </MemoryRouter>
    );
  };
}

const buildSubmission = (endpoint = 'agents') =>
  ({
    conversation: { conversationId: 'convo-1', endpoint },
    userMessage: {
      messageId: 'msg-1',
      conversationId: 'convo-1',
      text: 'Hello',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    },
    messages: [],
    isTemporary: false,
    initialResponse: {
      messageId: 'resp-1',
      conversationId: 'convo-1',
      parentMessageId: 'msg-1',
      text: '',
      isCreatedByUser: false,
      sender: 'Assistant',
    },
    endpointOption: { endpoint },
  }) as unknown as TSubmission;

const buildChatHelpers = () => ({
  setMessages: jest.fn(),
  getMessages: jest.fn(() => []),
  setConversation: jest.fn(),
  setIsSubmitting: jest.fn(),
  newConversation: jest.fn(),
});

const seedSteerableRun = ({ set }: MutableSnapshot) => {
  set(store.conversationByIndex(0), {
    conversationId: 'convo-1',
    endpoint: 'agents',
  } as TConversation);
  getDefaultStore().set(activeGenerationCreatedAtByConvoId('convo-1'), 1000);
  getDefaultStore().set(activeGenerationProtocolVersionByConvoId('convo-1'), 2);
};

/** The running turn: queued follow-ups chain off its in-flight response. */
const seedLiveBranch = (queryClient: QueryClient) =>
  queryClient.setQueryData(
    [QueryKeys.messages, 'convo-1'],
    [
      { ...buildSubmission().userMessage },
      {
        messageId: 'resp-1',
        conversationId: 'convo-1',
        parentMessageId: 'msg-1',
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    ],
  );

const renderSteering = (transport: Transport) =>
  renderHook(
    () => ({
      steering: useSteering({
        consumeDraft: jest.fn(),
        index: 0,
        conversationId: 'convo-1',
        conversation: { conversationId: 'convo-1', endpoint: 'agents' } as TConversation,
        isSubmitting: true,
        answerModeActive: false,
        sendNow: jest.fn(),
        stopGenerating: jest.fn(),
      }),
      queue: useAtomValue(queuedMessagesByConvoId('convo-1')),
    }),
    { wrapper: createWrapper(transport, seedSteerableRun, seedLiveBranch) },
  );

/** The host builds the pane's chat contract, as the chat view does. */
function ChatHost({ children }: { children: React.ReactNode }) {
  const helpers: ChatContract = useChatHelpers(0, 'convo-1');
  return <ChatContext.Provider value={helpers}>{children}</ChatContext.Provider>;
}

beforeEach(() => {
  resetQueueFamilies();
  resetSteerFamilies();
});

afterEach(() => {
  clearSubmissions(getDefaultStore());
  clearHeldSends(getDefaultStore());
});

describe('chat transport boundary', () => {
  describe('send (agents)', () => {
    it('starts the turn and attaches to its stream through the host transport', async () => {
      const fake = createFakeTransport();
      const submission = buildSubmission();
      const helpers = buildChatHelpers();
      renderHook(() => useResumableSSE(submission, helpers), {
        wrapper: createWrapper(fake.transport),
      });

      await waitFor(() => expect(fake.streams).toHaveLength(1));
      expect(fake.transport.start).toHaveBeenCalledTimes(1);
      const [request, options] = (fake.transport.start as jest.Mock).mock.calls[0];
      expect(request.server).toBe('/api/agents/chat/agents');
      expect(request.payload).toEqual(expect.objectContaining({ text: 'Hello' }));
      expect(options.signal).toBeInstanceOf(AbortSignal);
      expect(fake.transport.stream).toHaveBeenCalledWith({ token: 'test-token' });
      expect(fake.streams[0].url).toContain('/api/agents/chat/stream/convo-1');
      expect(fake.streams[0].url).toContain('generationCreatedAt=1000');
    });

    it('reports a rejected start as an error message without attaching a stream', async () => {
      const failure = Object.assign(new Error('Bad request'), {
        response: { status: 400, data: { message: 'Bad request' }, headers: {} },
      });
      const fake = createFakeTransport({ start: jest.fn(async () => Promise.reject(failure)) });
      const submission = buildSubmission();
      const helpers = buildChatHelpers();
      renderHook(() => useResumableSSE(submission, helpers), {
        wrapper: createWrapper(fake.transport),
      });

      await waitFor(() => expect(helpers.setIsSubmitting).toHaveBeenCalledWith(false));
      expect(fake.transport.start).toHaveBeenCalledTimes(1);
      expect(fake.streams).toHaveLength(0);
      expect(getDefaultStore().get(heldSendFamily(getReasoningStateKey('convo-1', 0)))).toEqual(
        expect.objectContaining({
          error: expect.stringContaining('Bad request'),
          retry: { kind: 'send' },
        }),
      );
      const written = helpers.setMessages.mock.calls.flatMap(([messages]) => messages);
      expect(written.some((message: { error?: boolean }) => message.error === true)).toBe(false);
    });
  });

  describe('abort', () => {
    const seedRun = ({ set }: MutableSnapshot) => {
      set(store.conversationByIndex(0), {
        conversationId: 'convo-1',
        endpoint: 'agents',
      } as TConversation);
      getDefaultStore().set(activeGenerationCreatedAtByConvoId('convo-1'), 1000);
      getDefaultStore().set(activeGenerationProtocolVersionByConvoId('convo-1'), 2);
    };

    it('stops a resumable generation through the host transport', async () => {
      const fake = createFakeTransport();
      const { result } = renderHook(() => useChatHelpers(0), {
        wrapper: createWrapper(fake.transport, seedRun),
      });

      await act(async () => {
        await result.current.stopGenerating();
      });

      expect(fake.transport.abort).toHaveBeenCalledTimes(1);
      expect((fake.transport.abort as jest.Mock).mock.calls[0][0]).toEqual({
        conversationId: 'convo-1',
        generationCreatedAt: 1000,
      });
    });

    it('settles a rejected stop without throwing to the caller', async () => {
      const failure = Object.assign(new Error('Not found'), { response: { status: 404 } });
      const fake = createFakeTransport({ abort: jest.fn(async () => Promise.reject(failure)) });
      const { result } = renderHook(() => useChatHelpers(0), {
        wrapper: createWrapper(fake.transport, seedRun),
      });

      await act(async () => {
        await expect(result.current.stopGenerating()).resolves.toBeUndefined();
      });
      expect(fake.transport.abort).toHaveBeenCalledTimes(1);
    });
  });

  describe('steer', () => {
    it('sends a steer to the running generation through the host transport', async () => {
      const fake = createFakeTransport({
        steer: jest.fn(async () => ({
          status: 'queued' as const,
          steerId: 'steer-1',
          position: 0,
          conversationId: 'convo-1',
          generationProtocolVersion: 2,
        })),
      });
      const { result } = renderSteering(fake.transport);

      act(() => {
        expect(result.current.steering.steerFromComposer('fold this in')).toBe(true);
      });

      await waitFor(() => expect(fake.transport.steer).toHaveBeenCalledTimes(1));
      expect((fake.transport.steer as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          conversationId: 'convo-1',
          generationCreatedAt: 1000,
          text: 'fold this in',
        }),
      );
      expect(result.current.queue).toEqual([]);
    });

    it('keeps a refused steer as a queued turn', async () => {
      const refusal = Object.assign(new Error('Steering unsupported'), {
        response: { status: 409, data: { code: 'STEER_UNSUPPORTED' } },
      });
      const fake = createFakeTransport({ steer: jest.fn(async () => Promise.reject(refusal)) });
      const { result } = renderSteering(fake.transport);

      act(() => {
        result.current.steering.steerFromComposer('do not lose me');
      });

      await waitFor(() =>
        expect(result.current.queue).toEqual([expect.objectContaining({ text: 'do not lose me' })]),
      );
      expect(fake.transport.steer).toHaveBeenCalledTimes(1);
    });
  });

  describe('steer controls', () => {
    const pendingSteer: PendingSteer = {
      steerId: 'steer-1',
      text: 'fold this in',
      status: 'pending',
      createdAt: 1,
    };
    const seedPendingSteer = (snapshot: MutableSnapshot) => {
      seedSteerableRun(snapshot);
      getDefaultStore().set(pendingSteersByConvoId('convo-1'), [pendingSteer]);
    };

    it('withdraws a waiting steer through the host transport', async () => {
      const fake = createFakeTransport({ cancelSteer: jest.fn(async () => ({ removed: true })) });
      const { result } = renderHook(
        () => ({
          reclaim: useSteerReclaim('convo-1'),
          pending: useAtomValue(pendingSteersByConvoId('convo-1')),
        }),
        { wrapper: createWrapper(fake.transport, seedPendingSteer) },
      );

      let outcome = '';
      await act(async () => {
        outcome = await result.current.reclaim(pendingSteer);
      });

      expect(outcome).toBe('reclaimed');
      expect((fake.transport.cancelSteer as jest.Mock).mock.calls[0][0]).toEqual({
        conversationId: 'convo-1',
        steerId: 'steer-1',
        generationCreatedAt: 1000,
      });
      expect(result.current.pending).toEqual([]);
    });

    it('escalates a waiting steer to an interrupt through the host transport', async () => {
      const fake = createFakeTransport({
        armSteer: jest.fn(async () => ({
          armed: true,
          preemptRevision: 1,
          generationProtocolVersion: 2,
        })),
      });
      const { result } = renderHook(
        () => ({
          escalate: useSteerEscalate('convo-1'),
          pending: useAtomValue(pendingSteersByConvoId('convo-1')),
        }),
        { wrapper: createWrapper(fake.transport, seedPendingSteer) },
      );

      act(() => result.current.escalate({ steerId: 'steer-1' }));

      await waitFor(() =>
        expect(result.current.pending).toEqual([
          expect.objectContaining({ steerId: 'steer-1', preempt: true }),
        ]),
      );
      expect((fake.transport.armSteer as jest.Mock).mock.calls[0][0]).toEqual({
        conversationId: 'convo-1',
        steerId: 'steer-1',
        generationCreatedAt: 1000,
      });
    });
  });

  describe('queue', () => {
    const receiptFor = (input: TEnqueueAgentQueuedTurnRequest, status = 'queued' as const) => ({
      ...input,
      queuedTurnId: 'queued-turn-1',
      status,
      revision: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });

    it('reads, adds and withdraws server queued turns through the host transport', async () => {
      const fake = createFakeTransport({
        enqueue: jest.fn(async (input: TEnqueueAgentQueuedTurnRequest) => receiptFor(input)),
        cancelQueued: jest.fn(async () => ({
          ...receiptFor({} as TEnqueueAgentQueuedTurnRequest),
          status: 'cancelled' as const,
        })),
      });
      const { result } = renderSteering(fake.transport);

      await waitFor(() => expect(fake.transport.listQueued).toHaveBeenCalled());
      expect((fake.transport.listQueued as jest.Mock).mock.calls[0][0]).toBe('convo-1');

      await act(async () => {
        expect(result.current.steering.queueFromComposer('after this run')).toBe(true);
      });

      await waitFor(() => expect(fake.transport.enqueue).toHaveBeenCalledTimes(1));
      expect((fake.transport.enqueue as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({ conversationId: 'convo-1', text: 'after this run' }),
      );
      await waitFor(() =>
        expect(result.current.queue[0].server).toEqual(
          expect.objectContaining({ id: 'queued-turn-1' }),
        ),
      );

      let discarded = false;
      await act(async () => {
        discarded = await result.current.steering.discardQueued(result.current.queue[0]);
      });
      expect(discarded).toBe(true);
      expect(fake.transport.cancelQueued).toHaveBeenCalledWith({
        conversationId: 'convo-1',
        queuedTurnId: 'queued-turn-1',
      });
    });

    it('keeps a turn queued locally when the server has no queue', async () => {
      const unsupported = Object.assign(new Error('Not found'), { response: { status: 404 } });
      const fake = createFakeTransport({
        enqueue: jest.fn(async () => Promise.reject(unsupported)),
      });
      const { result } = renderSteering(fake.transport);

      await act(async () => {
        result.current.steering.queueFromComposer('hold me here');
      });

      await waitFor(() => expect(fake.transport.enqueue).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(result.current.queue[0]?.server).toBeUndefined());
      expect(result.current.queue).toEqual([expect.objectContaining({ text: 'hold me here' })]);
    });
  });

  describe('resume', () => {
    /** The resume-on-load path and the stream hook a chat view mounts, read through `useChat`. */
    const useResumablePane = () => {
      const helpers = useChatContext();
      useResumeOnLoad('convo-1', helpers.getMessages, 0, true);
      const submission = useAtomValue(submissionByIndex(0));
      useResumableSSE(submission, helpers, false, 0);
      const showConversation = useSetRecoilState(store.conversationByIndex(0));
      return { ...useChat(), showConversation };
    };

    const seedConversation = ({ set }: MutableSnapshot) =>
      set(store.conversationByIndex(0), {
        conversationId: 'convo-1',
        endpoint: 'agents',
      } as TConversation);

    let status: StreamStatusResponse;
    /** A running job as the status route reports it, with the turn it answers. */
    const runningStatus = (): StreamStatusResponse => ({
      active: true,
      streamId: 'convo-1',
      status: 'running',
      createdAt: 2000,
      generationProtocolVersion: 2,
      resumeState: {
        runSteps: [],
        aggregatedContent: [],
        userMessage: {
          messageId: 'msg-1',
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          conversationId: 'convo-1',
          text: 'Hello',
        },
        responseMessageId: 'resp-1',
        conversationId: 'convo-1',
      } as StreamStatusResponse['resumeState'],
    });
    const statusReads = () =>
      (request.get as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/status/'))
        .length;

    beforeEach(() => {
      status = { active: false };
      /** The status read is the server's answer to "is anything running"; the stream itself
       *  comes from the fake transport. */
      jest
        .spyOn(request, 'get')
        .mockImplementation(async (url: string) =>
          url.includes('/api/agents/chat/status/') ? status : [],
        );
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    /** Resume waits for the startup config, which decides a rebuilt turn's retention. */
    const seedStartupConfig = (queryClient: QueryClient) => {
      queryClient.setQueryData(startupConfigKey(false), {});
      /** The turn the running generation answers, as history holds it on reload. */
      queryClient.setQueryData([QueryKeys.messages, 'convo-1'], [buildSubmission().userMessage]);
    };

    const renderPane = (
      transport: Transport,
      seed: (snapshot: MutableSnapshot) => void = seedConversation,
    ) => {
      const Wrapper = createWrapper(transport, seed, seedStartupConfig);
      return renderHook(useResumablePane, {
        wrapper: ({ children }) => (
          <Wrapper>
            <ChatHost>{children}</ChatHost>
          </Wrapper>
        ),
      });
    };

    it('reattaches to a running generation through the host transport', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      await waitFor(() => expect(statusReads()).toBe(1));
      expect(fake.streams).toHaveLength(0);

      status = runningStatus();
      await act(async () => {
        await result.current.resumeStream();
      });

      await waitFor(() => expect(fake.streams).toHaveLength(1));
      expect(fake.transport.stream).toHaveBeenCalledWith({ token: 'test-token' });
      expect(fake.streams[0].url).toContain('/api/agents/chat/stream/convo-1');
      expect(fake.streams[0].url).toContain('resume=true');
      expect(fake.streams[0].url).toContain('generationCreatedAt=2000');
      expect(fake.transport.start).not.toHaveBeenCalled();
    });

    it('re-reads the status and stays detached when nothing is running', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      await waitFor(() => expect(statusReads()).toBe(1));

      await act(async () => {
        await result.current.resumeStream();
      });

      await waitFor(() => expect(statusReads()).toBe(2));
      expect(fake.streams).toHaveLength(0);
      expect(result.current.status).toBe('ready');
    });

    it('holds a request until the pane has loaded the conversation the route names', async () => {
      const store$ = getDefaultStore();
      const fake = createFakeTransport();
      /** The pane still shows the other conversation it is navigating away from. */
      const { result } = renderPane(fake.transport, ({ set }) =>
        set(store.conversationByIndex(0), {
          conversationId: 'anthropic-convo',
          endpoint: 'anthropic',
        } as TConversation),
      );
      status = runningStatus();

      await act(async () => {
        await result.current.resumeStream();
      });
      expect([...store$.get(resumeRequestsAtom)]).toEqual(['convo-1']);
      expect(fake.streams).toHaveLength(0);

      act(() =>
        result.current.showConversation({
          conversationId: 'convo-1',
          endpoint: 'agents',
        } as TConversation),
      );

      await waitFor(() => expect(fake.streams).toHaveLength(1));
      expect(fake.streams[0].url).toContain('resume=true');
      expect([...store$.get(resumeRequestsAtom)]).toEqual([]);
    });

    it("answers its own conversation's request and leaves another pane's pending", async () => {
      const store = getDefaultStore();
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      await waitFor(() => expect(statusReads()).toBe(1));

      await act(async () => {
        /** Another pane asks in the same tick, before any effect runs. */
        store.set(resumeRequestsAtom, (pending) => new Set(pending).add('convo-2'));
        await result.current.resumeStream();
      });

      await waitFor(() => expect(statusReads()).toBe(2));
      expect([...store.get(resumeRequestsAtom)]).toEqual(['convo-2']);
      store.set(resumeRequestsAtom, new Set<string>());
    });

    it('resolves a tool part against an attachment streamed mid-run', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      await waitFor(() => expect(statusReads()).toBe(1));
      /** The run has a memory call whose output reads as a success; its error artifact has not
       *  arrived, and the message cache keeps no attachments until the final. */
      const running = runningStatus();
      running.resumeState = {
        ...running.resumeState,
        aggregatedContent: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'mem-1',
              type: 'tool_call',
              name: 'set_memory',
              args: '{"key":"k","value":"v"}',
              output: 'Memory set for key "k"',
              progress: 1,
            },
          },
        ],
      } as StreamStatusResponse['resumeState'];
      status = running;
      await act(async () => {
        await result.current.resumeStream();
      });
      await waitFor(() => expect(fake.streams).toHaveLength(1));
      act(() =>
        fake.streams[0].options.onEvent({
          type: 'sync',
          data: { sync: true, resumeState: running.resumeState, pendingEvents: [] },
        }),
      );

      const toolPart = () =>
        result.current.messages.find((message) => message.id === 'resp-1')?.parts[0];
      await waitFor(() => expect(toolPart()).toMatchObject({ state: 'output-available' }));

      act(() =>
        fake.streams[0].options.onEvent({
          type: 'attachment',
          data: {
            messageId: 'resp-1',
            conversationId: 'convo-1',
            toolCallId: 'mem-1',
            type: Tools.memory,
            [Tools.memory]: { type: 'error', key: 'k', value: 'v' },
          },
        }),
      );

      await waitFor(() =>
        expect(toolPart()).toMatchObject({ type: 'tool-set_memory', state: 'output-error' }),
      );
      expect(result.current.status).not.toBe('ready');
    });

    it('reports a reattached stream that fails as an error', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      await waitFor(() => expect(statusReads()).toBe(1));
      status = runningStatus();
      await act(async () => {
        await result.current.resumeStream();
      });
      await waitFor(() => expect(fake.streams).toHaveLength(1));

      /** The run ends with the error, and the teardown re-reads the status to confirm it. */
      status = { active: false, status: 'error', createdAt: 2000, generationProtocolVersion: 2 };
      act(() =>
        fake.streams[0].options.onEvent({ type: 'error', data: { message: 'Generation failed' } }),
      );

      await waitFor(() => expect(result.current.status).toBe('error'));
      expect(result.current.error?.message).toContain('Generation failed');
    });

    it('reports a failure on a stream reattached without resume state', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      await waitFor(() => expect(statusReads()).toBe(1));
      /** An older server answers a running job without the turn it belongs to. */
      status = { active: true, streamId: 'convo-1', status: 'running', createdAt: 2000 };
      await act(async () => {
        await result.current.resumeStream();
      });
      await waitFor(() => expect(fake.streams).toHaveLength(1));

      status = { active: false, status: 'error', createdAt: 2000 };
      act(() => fake.streams[0].options.onEvent({ type: 'error', data: { message: 'x' } }));

      await waitFor(() => expect(result.current.status).toBe('error'));
      expect(result.current.error?.message).toContain('x');
    });
  });

  describe('useChat', () => {
    const consumeDraft = jest.fn();
    const sendNow = jest.fn();

    /**
     * A pane as the chat view mounts it: the stream hook for its submissions and the composer's
     * steering, with the turn itself driven through `useChat`.
     */
    const usePane = () => {
      const helpers = useChatContext();
      const submission = useAtomValue(submissionByIndex(0));
      useResumableSSE(submission, helpers, false, 0);
      const steering = useSteering({
        consumeDraft,
        index: 0,
        conversationId: 'convo-1',
        conversation: helpers.conversation,
        isSubmitting: helpers.isSubmitting,
        answerModeActive: false,
        sendNow,
        stopGenerating: helpers.stopGenerating,
      });
      const queue = useAtomValue(queuedMessagesByConvoId('convo-1'));
      const queryClient = useQueryClient();
      return { chat: useChat(), submission, steering, queue, queryClient };
    };

    const seedConversation = ({ set }: MutableSnapshot) =>
      set(store.conversationByIndex(0), {
        conversationId: 'convo-1',
        endpoint: 'agents',
        model: 'gpt-4o',
        agent_id: 'agent-1',
      } as TConversation);

    const seedCache = (queryClient: QueryClient) => {
      queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: { order: 0 } });
      queryClient.setQueryData([QueryKeys.agent, 'agent-1'], {
        id: 'agent-1',
        provider: EModelEndpoint.openAI,
        model: 'gpt-4o',
      });
      queryClient.setQueryData(startupConfigKey(false), {});
      queryClient.setQueryData([QueryKeys.messages, 'convo-1'], []);
    };

    beforeEach(() => {
      /** Teardown confirms with the status route that the run it attached to has ended. */
      jest
        .spyOn(request, 'get')
        .mockImplementation(async (url: string) =>
          url.includes('/api/agents/chat/status/')
            ? { active: false, createdAt: 1000, generationProtocolVersion: 2 }
            : [],
        );
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const renderPane = (transport: Transport) => {
      const Wrapper = createWrapper(transport, seedConversation, seedCache);
      return renderHook(usePane, {
        wrapper: ({ children }) => (
          <Wrapper>
            <ChatHost>{children}</ChatHost>
          </Wrapper>
        ),
      });
    };

    type Pane = ReturnType<typeof renderPane>['result'];

    /** Sends a turn in the AI SDK message shape and waits for its stream to attach. */
    const sendTurn = async (result: Pane, fake: ReturnType<typeof createFakeTransport>) => {
      act(() => {
        result.current.chat.sendMessage({ parts: [{ type: 'text', text: 'Hello' }] });
      });
      await waitFor(() => expect(fake.streams).toHaveLength(1));
      const { submission } = result.current;
      const responseMessageId = submission?.initialResponse?.messageId;
      if (!submission || !responseMessageId) {
        throw new Error('The turn left no submission with a response placeholder');
      }
      return {
        onEvent: fake.streams[0].options.onEvent,
        userMessageId: submission.userMessage.messageId,
        responseMessageId,
      };
    };

    it('sends a turn through the host transport and streams its response into messages', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      expect(result.current.chat.status).toBe('ready');

      const { onEvent, userMessageId, responseMessageId } = await sendTurn(result, fake);

      expect(fake.transport.start).toHaveBeenCalledTimes(1);
      const [startRequest] = (fake.transport.start as jest.Mock).mock.calls[0];
      expect(startRequest.server).toBe('/api/agents/chat/agents');
      expect(startRequest.payload).toEqual(expect.objectContaining({ text: 'Hello' }));
      expect(fake.streams[0].url).toContain('generationCreatedAt=1000');
      expect(result.current.chat.status).toBe('submitted');
      expect(result.current.chat.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: userMessageId,
            role: 'user',
            parts: [expect.objectContaining({ type: 'text', text: 'Hello' })],
          }),
        ]),
      );

      act(() =>
        onEvent({
          type: 'created',
          data: {
            created: true,
            message: { messageId: userMessageId, conversationId: 'convo-1', text: 'Hello' },
          },
        }),
      );
      act(() =>
        onEvent({
          type: 'text',
          data: {
            message: true,
            text: 'Hi there',
            messageId: responseMessageId,
            parentMessageId: userMessageId,
          },
        }),
      );
      await waitFor(() => expect(result.current.chat.status).toBe('streaming'));

      const responseMessage = {
        messageId: responseMessageId,
        conversationId: 'convo-1',
        parentMessageId: userMessageId,
        isCreatedByUser: false,
        sender: 'Assistant',
        text: 'Hi there',
        content: [{ type: ContentTypes.TEXT as const, text: 'Hi there' }],
      };
      await act(async () => {
        await onEvent({
          type: 'final',
          data: {
            final: true,
            conversation: { conversationId: 'convo-1', endpoint: EModelEndpoint.agents },
            requestMessage: { messageId: userMessageId, conversationId: 'convo-1', text: 'Hello' },
            responseMessage,
          },
        });
      });

      await waitFor(() => expect(result.current.chat.status).toBe('ready'));
      expect(result.current.chat.error).toBeUndefined();
      expect(result.current.chat.messages.at(-1)).toEqual(
        expect.objectContaining({
          id: responseMessageId,
          role: 'assistant',
          parts: [expect.objectContaining({ type: 'text', text: 'Hi there' })],
        }),
      );
    });

    it('stops the running turn through the host transport and settles it as ready', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      const { onEvent, userMessageId, responseMessageId } = await sendTurn(result, fake);

      await act(async () => {
        await result.current.chat.stop();
      });

      expect(fake.transport.abort).toHaveBeenCalledTimes(1);
      expect((fake.transport.abort as jest.Mock).mock.calls[0][0]).toEqual({
        conversationId: 'convo-1',
        generationCreatedAt: 1000,
      });
      expect(result.current.chat.status).toBe('submitted');

      /** The server answers the stop with the aborted run's final frame. */
      await act(async () => {
        await onEvent({
          type: 'final',
          data: {
            final: true,
            aborted: true,
            conversation: { conversationId: 'convo-1', endpoint: EModelEndpoint.agents },
            requestMessage: { messageId: userMessageId, conversationId: 'convo-1', text: 'Hello' },
            responseMessage: {
              messageId: responseMessageId,
              conversationId: 'convo-1',
              parentMessageId: userMessageId,
              isCreatedByUser: false,
              text: '',
              unfinished: true,
            },
          },
        });
      });

      await waitFor(() => expect(result.current.chat.status).toBe('ready'));
      expect(result.current.chat.error).toBeUndefined();
      expect(result.current.chat.messages.map((message) => message.id)).toEqual([
        userMessageId,
        responseMessageId,
      ]);
    });

    it('steers and queues behind the turn it started, and refuses a second send', async () => {
      const fake = createFakeTransport({
        steer: jest.fn(async () => ({
          status: 'queued' as const,
          steerId: 'steer-1',
          position: 0,
          conversationId: 'convo-1',
          generationProtocolVersion: 2,
        })),
        enqueue: jest.fn(async (input: TEnqueueAgentQueuedTurnRequest) => ({
          ...input,
          queuedTurnId: 'queued-turn-1',
          status: 'queued' as const,
          revision: 0,
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        })),
      });
      const { result } = renderPane(fake.transport);
      await sendTurn(result, fake);

      let sent: false | void = undefined;
      act(() => {
        sent = result.current.chat.sendMessage({ text: 'not now' });
      });
      expect(sent).toBe(false);
      expect(fake.transport.start).toHaveBeenCalledTimes(1);

      act(() => {
        expect(result.current.steering.steerFromComposer('fold this in')).toBe(true);
      });
      await waitFor(() => expect(fake.transport.steer).toHaveBeenCalledTimes(1));
      expect((fake.transport.steer as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          conversationId: 'convo-1',
          generationCreatedAt: 1000,
          text: 'fold this in',
        }),
      );

      await act(async () => {
        expect(result.current.steering.queueFromComposer('after this run')).toBe(true);
      });
      await waitFor(() => expect(fake.transport.enqueue).toHaveBeenCalledTimes(1));
      expect((fake.transport.enqueue as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({ conversationId: 'convo-1', text: 'after this run' }),
      );
      await waitFor(() =>
        expect(result.current.queue).toEqual([
          expect.objectContaining({
            text: 'after this run',
            server: expect.objectContaining({ id: 'queued-turn-1' }),
          }),
        ]),
      );
      expect(result.current.chat.status).toBe('submitted');
      expect(fake.transport.start).toHaveBeenCalledTimes(1);
    });

    it('reports a rejected start as the chat error', async () => {
      const failure = Object.assign(new Error('Bad request'), {
        response: { status: 400, data: { message: 'Bad request' }, headers: {} },
      });
      const fake = createFakeTransport({ start: jest.fn(async () => Promise.reject(failure)) });
      const { result } = renderPane(fake.transport);

      act(() => {
        result.current.chat.sendMessage({ text: 'Hello' });
      });

      await waitFor(() => expect(result.current.chat.status).toBe('error'));
      expect(fake.streams).toHaveLength(0);
      expect(result.current.chat.error).toBeInstanceOf(Error);
      expect(result.current.chat.error?.message).toContain('Bad request');
    });

    it('reports a stream that fails mid-turn as the chat error', async () => {
      const fake = createFakeTransport();
      const { result } = renderPane(fake.transport);
      const { onEvent } = await sendTurn(result, fake);

      act(() => onEvent({ type: 'error', data: { message: 'Generation failed' } }));

      await waitFor(() => expect(result.current.chat.status).toBe('error'));
      expect(result.current.chat.error?.message).toContain('Generation failed');
    });

    it('keeps a server queued row across reload in the Send now gap and cancels it on an old server', async () => {
      const queuedRow = {
        queuedTurnId: 'qt-1',
        clientRequestId: 'req-1',
        conversationId: 'convo-1',
        parentMessageId: 'msg-parent',
        text: 'Follow up after reload',
        status: 'queued' as const,
        revision: 1,
        createdAt: new Date(1000).toISOString(),
        updatedAt: new Date(1000).toISOString(),
        files: [{ file_id: 'file-1', filename: 'notes.txt', type: 'text/plain' }],
        quotes: ['important excerpt'],
        manualSkills: ['research'],
      };
      const fake = createFakeTransport({
        listQueued: jest.fn(async () => [queuedRow]),
        steer: jest.fn(async () => {
          throw { response: { status: 404, data: { code: 'NO_ACTIVE_RUN' } } };
        }),
      });
      const first = renderPane(fake.transport);
      await sendTurn(first.result, fake);
      await waitFor(() => expect(first.result.current.queue).toHaveLength(1));

      act(() => first.result.current.steering.sendQueuedNow(first.result.current.queue[0]));
      await waitFor(() => expect(fake.transport.steer).toHaveBeenCalledTimes(1));
      expect(fake.transport.cancelQueued).not.toHaveBeenCalled();
      expect(fake.transport.steer).toHaveBeenCalledWith(
        expect.objectContaining({ queuedTurnId: 'qt-1' }),
      );

      first.unmount();
      resetQueueFamilies();
      resetSteerFamilies();
      const reloaded = renderPane(
        createFakeTransport({ listQueued: jest.fn(async () => [queuedRow]) }).transport,
      );
      await waitFor(() => expect(reloaded.result.current.queue).toHaveLength(1));
      expect(reloaded.result.current.queue[0]).toMatchObject({
        text: queuedRow.text,
        files: [expect.objectContaining({ file_id: 'file-1', filename: 'notes.txt' })],
        quotes: ['important excerpt'],
        manualSkills: ['research'],
      });
      expect(sendNow).not.toHaveBeenCalled();
      reloaded.unmount();
      resetQueueFamilies();
      resetSteerFamilies();

      const oldServer = createFakeTransport({
        listQueued: jest.fn(async () => [queuedRow]),
        steer: jest.fn(async () => ({
          status: 'queued' as const,
          steerId: 'srv-1',
          position: 1,
          conversationId: 'convo-1',
          generationProtocolVersion: 2,
        })),
        cancelQueued: jest.fn(async () => ({ ...queuedRow, status: 'cancelled' as const })),
      });
      const rolling = renderPane(oldServer.transport);
      await sendTurn(rolling.result, oldServer);
      await waitFor(() => expect(rolling.result.current.queue).toHaveLength(1));
      act(() => rolling.result.current.steering.sendQueuedNow(rolling.result.current.queue[0]));
      await waitFor(() =>
        expect(oldServer.transport.cancelQueued).toHaveBeenCalledWith({
          conversationId: 'convo-1',
          queuedTurnId: 'qt-1',
        }),
      );
    });

    it('keeps a leftover steer when a server-loaded row is polled during an in-flight Send now', async () => {
      const queuedRow = {
        queuedTurnId: 'qt-leftover',
        clientRequestId: 'req-leftover',
        conversationId: 'convo-1',
        parentMessageId: 'msg-parent',
        text: 'Leftover from server row',
        status: 'queued' as const,
        revision: 1,
        createdAt: new Date(1000).toISOString(),
        updatedAt: new Date(1000).toISOString(),
      };
      let receipts: TAgentQueuedTurnReceipt[] = [queuedRow];
      let resolveSteer!: (res: Awaited<ReturnType<Transport['steer']>>) => void;
      let sentClientSteerId = '';
      const fake = createFakeTransport({
        listQueued: jest.fn(async () => receipts),
        steer: jest.fn(
          (req) =>
            new Promise((resolve) => {
              sentClientSteerId = req.clientSteerId ?? '';
              resolveSteer = resolve;
            }),
        ),
      });
      const { result } = renderPane(fake.transport);
      const { onEvent, userMessageId, responseMessageId } = await sendTurn(result, fake);
      await waitFor(() => expect(result.current.queue).toHaveLength(1));
      expect(result.current.queue[0].id).toBe('req-leftover');

      act(() => result.current.steering.sendQueuedNow(result.current.queue[0]));
      await waitFor(() => expect(sentClientSteerId).not.toBe(''));

      // 202 arrives while a poll started during the claim resolves with the claimed server row.
      await act(async () => {
        resolveSteer({
          status: 'queued',
          steerId: 'srv-leftover',
          position: 1,
          conversationId: 'convo-1',
          generationProtocolVersion: 2,
          queuedTurnHandled: true,
        });
      });
      receipts = [{ ...queuedRow, status: 'claimed' as const }];
      await act(async () => {
        await result.current.queryClient.refetchQueries([QueryKeys.agentQueuedTurns, 'convo-1']);
      });
      expect(result.current.queue).toHaveLength(0);

      // Run ends before the steer is applied (leftover).
      await act(async () => {
        await onEvent({
          type: 'final',
          data: {
            final: true,
            aborted: true,
            generationProtocolVersion: 2,
            pendingSteers: [
              {
                steerId: 'srv-leftover',
                clientSteerId: sentClientSteerId,
                text: queuedRow.text,
                createdAt: 1000,
              },
            ],
            conversation: { conversationId: 'convo-1' },
            requestMessage: {
              messageId: userMessageId,
              conversationId: 'convo-1',
              text: 'Hello',
              isCreatedByUser: true,
            },
            responseMessage: {
              messageId: responseMessageId,
              conversationId: 'convo-1',
              parentMessageId: userMessageId,
              isCreatedByUser: false,
              sender: 'Assistant',
              text: 'Stopped',
              unfinished: true,
            },
          },
        });
      });

      // Next server poll returns [] because the server cancelled the row.
      receipts = [];
      await act(async () => {
        await result.current.queryClient.refetchQueries([QueryKeys.agentQueuedTurns, 'convo-1']);
      });
      expect(result.current.queue).toEqual([
        expect.objectContaining({ text: queuedRow.text, server: undefined }),
      ]);
    });

    it('restores a server row when leaving the chat before a refused Send now', async () => {
      const row: TAgentQueuedTurnReceipt = {
        queuedTurnId: 'qt-unmount',
        clientRequestId: 'req-unmount',
        conversationId: 'convo-1',
        parentMessageId: 'msg-parent',
        text: 'Survives leaving chat',
        status: 'queued',
        revision: 1,
        createdAt: new Date(1000).toISOString(),
        updatedAt: new Date(1000).toISOString(),
      };
      let rejectSteer!: (err: unknown) => void;
      const sentIds: string[] = [];
      const fake = createFakeTransport({
        listQueued: jest.fn(async () => [row]),
        steer: jest.fn(
          (req) =>
            new Promise((_resolve, reject) => {
              sentIds.push(req.queuedTurnId ?? '');
              rejectSteer = reject;
            }),
        ),
      });

      const first = renderSteering(fake.transport);
      await waitFor(() => expect(first.result.current.queue).toHaveLength(1));
      act(() => first.result.current.steering.sendQueuedNow(first.result.current.queue[0]));
      await waitFor(() => expect(sentIds).toEqual(['qt-unmount']));

      first.unmount();
      await act(async () => {
        rejectSteer({ response: { status: 404, data: { code: 'NO_ACTIVE_RUN' } } });
        await Promise.resolve();
      });

      const returned = renderSteering(fake.transport);
      await waitFor(() =>
        expect(returned.result.current.queue).toEqual([
          expect.objectContaining({ text: row.text }),
        ]),
      );
    });

    it('restores chat A server row when chat B steers before A is refused', async () => {
      const rowA: TAgentQueuedTurnReceipt = {
        queuedTurnId: 'qt-chat-a',
        clientRequestId: 'req-chat-a',
        conversationId: 'convo-1',
        parentMessageId: 'msg-parent',
        text: 'Chat A waiting row',
        status: 'queued',
        revision: 1,
        createdAt: new Date(1000).toISOString(),
        updatedAt: new Date(1000).toISOString(),
      };
      let rejectA!: (err: unknown) => void;
      let resolveB!: (res: Awaited<ReturnType<Transport['steer']>>) => void;
      const sentConvos: string[] = [];
      const fake = createFakeTransport({
        listQueued: jest.fn(async (convoId) => (convoId === 'convo-1' ? [rowA] : [])),
        steer: jest.fn(
          (req) =>
            new Promise((resolve, reject) => {
              sentConvos.push(req.conversationId);
              if (req.conversationId === 'convo-1') {
                rejectA = reject;
              } else {
                resolveB = resolve;
              }
            }),
        ),
      });
      const seedTwoChats = (snapshot: MutableSnapshot) => {
        seedSteerableRun(snapshot);
        getDefaultStore().set(activeGenerationCreatedAtByConvoId('convo-2'), 2000);
        getDefaultStore().set(activeGenerationProtocolVersionByConvoId('convo-2'), 2);
      };
      const { result, rerender } = renderHook(
        ({ convoId }: { convoId: string }) => ({
          steering: useSteering({
            consumeDraft: jest.fn(),
            index: 0,
            conversationId: convoId,
            conversation: { conversationId: convoId, endpoint: 'agents' } as TConversation,
            isSubmitting: true,
            answerModeActive: false,
            sendNow: jest.fn(),
            stopGenerating: jest.fn(),
          }),
          queueA: useAtomValue(queuedMessagesByConvoId('convo-1')),
          queryClient: useQueryClient(),
        }),
        {
          initialProps: { convoId: 'convo-1' },
          wrapper: createWrapper(fake.transport, seedTwoChats, seedLiveBranch),
        },
      );

      await waitFor(() => expect(result.current.queueA).toHaveLength(1));
      act(() => result.current.steering.sendQueuedNow(result.current.queueA[0]));
      await waitFor(() => expect(sentConvos).toEqual(['convo-1']));

      rerender({ convoId: 'convo-2' });
      act(() => {
        result.current.steering.submitSteer('Steer in chat B');
      });
      await waitFor(() => expect(sentConvos).toEqual(['convo-1', 'convo-2']));

      await act(async () => {
        rejectA({ response: { status: 404, data: { code: 'NO_ACTIVE_RUN' } } });
        resolveB({
          status: 'queued',
          steerId: 'srv-b',
          position: 1,
          conversationId: 'convo-2',
          generationProtocolVersion: 2,
        });
        await Promise.resolve();
      });

      rerender({ convoId: 'convo-1' });
      await act(async () => {
        await result.current.queryClient.refetchQueries([QueryKeys.agentQueuedTurns, 'convo-1']);
      });
      expect(result.current.queueA).toEqual([expect.objectContaining({ text: rowA.text })]);
    });

    it('restores a second Send now row waiting in dispatch when leaving before the first answers', async () => {
      const row1: TAgentQueuedTurnReceipt = {
        queuedTurnId: 'qt-first',
        clientRequestId: 'req-first',
        conversationId: 'convo-1',
        parentMessageId: 'msg-parent',
        text: 'First waiting row',
        status: 'queued',
        revision: 1,
        createdAt: new Date(1000).toISOString(),
        updatedAt: new Date(1000).toISOString(),
      };
      const row2: TAgentQueuedTurnReceipt = {
        queuedTurnId: 'qt-second',
        clientRequestId: 'req-second',
        conversationId: 'convo-1',
        parentMessageId: 'msg-parent',
        text: 'Second waiting row',
        status: 'queued',
        revision: 2,
        createdAt: new Date(2000).toISOString(),
        updatedAt: new Date(2000).toISOString(),
      };
      const sentIds: string[] = [];
      const fake = createFakeTransport({
        listQueued: jest.fn(async () => [row1, row2]),
        steer: jest.fn(
          (req) =>
            new Promise(() => {
              sentIds.push(req.queuedTurnId ?? '');
            }),
        ),
      });

      const first = renderSteering(fake.transport);
      await waitFor(() => expect(first.result.current.queue).toHaveLength(2));
      const [item1, item2] = first.result.current.queue;
      act(() => {
        first.result.current.steering.sendQueuedNow(item1);
        first.result.current.steering.sendQueuedNow(item2);
      });
      await waitFor(() => expect(sentIds).toEqual(['qt-first']));

      first.unmount();

      const returned = renderSteering(fake.transport);
      await waitFor(() =>
        expect(returned.result.current.queue).toEqual([
          expect.objectContaining({ text: row2.text }),
        ]),
      );
      expect(sentIds).toEqual(['qt-first']);
    });
  });
});
