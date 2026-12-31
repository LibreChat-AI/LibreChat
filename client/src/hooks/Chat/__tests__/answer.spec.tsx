import { QueryKeys, request } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ChatEvent, ChatTransportOptions, TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Transport } from '~/hooks/Chat/contract';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { ChatTransportContext } from '~/Providers/ChatTransportContext';
import useAnswer from '../answer';

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: 'user-1' } }),
}));

const CHAT = 'chat-1';
const RUN = 'resp_1';
const row = (messageId: string, isCreatedByUser: boolean, parentMessageId: string): TMessage => ({
  messageId,
  parentMessageId,
  isCreatedByUser,
  text: messageId,
  conversationId: CHAT,
});
const QUESTION = row('question', true, 'root');
const STORED = {
  ...row(RUN, false, 'question'),
  content: [{ type: 'text', text: 'All of it.' }],
} as TMessage;

const pause = {
  actionId: 'action-1',
  streamId: RUN,
  conversationId: CHAT,
  payload: {
    type: 'tool_approval',
    action_requests: [{ tool_call_id: 'call_1', name: 'search', arguments: {} }],
    review_configs: [{ tool_call_id: 'call_1', allowed_decisions: ['approve', 'reject'] }],
  },
};
const resumed = {
  runSteps: [],
  aggregatedContent: [{ type: 'text', text: 'The first half' }],
  userMessage: { messageId: 'question', conversationId: CHAT },
  responseMessageId: RUN,
  conversationId: CHAT,
};
const snapshot = {
  type: 'sync',
  data: { sync: true, resumeState: resumed, pendingEvents: [] },
} as unknown as ChatEvent;

function follow(answering?: Record<string, string[]>, stoppableRunIds?: string[]) {
  const streams: { url: string; options: ChatTransportOptions }[] = [];
  const transport = {
    stream: () => ({
      send: jest.fn(),
      reconnectToStream: ({ url }: { url: string }, options: ChatTransportOptions) => {
        streams.push({ url, options });
        return { closed: false };
      },
    }),
  } as unknown as Transport;
  const review = jest.fn(async (): Promise<object> => ({}));
  const status = jest
    .spyOn(request, 'get')
    .mockImplementation(async (url: string) =>
      url.endsWith('/review')
        ? review()
        : { active: true, streamId: RUN, createdAt: 1_000, generationProtocolVersion: 2 },
    );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const read = jest.fn(async () => [QUESTION, STORED]);
  queryClient.setQueryData([QueryKeys.messages, CHAT], [QUESTION]);
  queryClient.setQueryData([QueryKeys.activeJobs], {
    activeJobIds: [],
    answering,
    stoppableRunIds,
  });
  const settings = { ...defaultChatSettings, auth: { token: 'token', isAuthenticated: true } };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <ChatSettingsContext.Provider value={settings}>
        <ChatTransportContext.Provider value={transport}>{children}</ChatTransportContext.Provider>
      </ChatSettingsContext.Provider>
    </QueryClientProvider>
  );
  /** What each render shows, with the chat's own messages beside the answer. */
  const drawn: { answer: ReturnType<typeof useAnswer>; messages: TMessage[] }[] = [];
  const useBoth = () => {
    const { data = [] } = useQuery([QueryKeys.messages, CHAT], read, { staleTime: Infinity });
    const answer = useAnswer(QUESTION);
    drawn.push({ answer, messages: data });
    return answer;
  };
  const hook = renderHook(useBoth, { wrapper });
  const send = (event: ChatEvent) => act(async () => streams[0].options.onEvent(event));
  return { ...hook, queryClient, streams, status, review, read, send, drawn };
}

afterEach(() => jest.restoreAllMocks());

it('asks for nothing while no run writes into the chat', async () => {
  const { result, status, streams } = follow();
  await act(async () => undefined);
  expect(result.current).toBeUndefined();
  expect(status).not.toHaveBeenCalled();
  expect(streams).toHaveLength(0);
});

it("reads the answer from the run's own stream and leaves the chat's messages alone", async () => {
  const { result, queryClient, streams, read, send } = follow({ [CHAT]: [RUN] });
  await waitFor(() => expect(streams).toHaveLength(1));
  expect(streams[0].url).toContain(`/chat/stream/${RUN}`);
  await send({ type: 'open' } as ChatEvent);
  await send(snapshot);
  await waitFor(() =>
    expect(result.current).toEqual({
      messageId: RUN,
      content: [expect.objectContaining({ text: 'The first half' })],
      startedAt: 1_000,
    }),
  );
  expect(queryClient.getQueryData([QueryKeys.messages, CHAT])).toEqual([QUESTION]);
  expect(read).not.toHaveBeenCalled();
});

it.each([
  [
    'came while it attached',
    { pendingEvents: [{ event: 'on_pending_action', data: pause }] },
    {},
    null,
  ],
  ['is in the snapshot', {}, { pendingAction: pause }, null],
  ['comes later', {}, {}, { type: 'pending_action', data: pause }],
])('shows no controls when what the run asks its owner %s', async (_when, frame, state, later) => {
  const { result, streams, send } = follow({ [CHAT]: [RUN] });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  const call = { type: 'tool_call', tool_call: { id: 'call_1', name: 'search', args: '{}' } };
  const aggregatedContent = [call];
  await send({
    type: 'sync',
    data: {
      sync: true,
      pendingEvents: [],
      ...frame,
      resumeState: { ...resumed, pendingAction: undefined, ...state, aggregatedContent },
    },
  } as unknown as ChatEvent);
  if (later) await send(later as unknown as ChatEvent);
  await waitFor(() => expect(result.current?.content).toHaveLength(1));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(JSON.stringify(result.current)).toContain('call_1');
  expect(JSON.stringify(result.current)).not.toContain('action-1');
});

it("reads the chat's messages when the run is over, and keeps the answer until they are in", async () => {
  const { result, streams, read, send, drawn } = follow({ [CHAT]: [RUN] });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  await send(snapshot);
  await waitFor(() => expect(result.current?.content).toHaveLength(1));
  drawn.length = 0;
  await send({
    type: 'final',
    data: { final: true, reconcile: true, terminalStatus: 'complete', generationCreatedAt: 1_000 },
  } as unknown as ChatEvent);
  await waitFor(() => expect(drawn.at(-1)?.messages).toEqual([QUESTION, STORED]));
  expect(read).toHaveBeenCalledTimes(1);
  for (const { answer, messages } of drawn)
    expect(messages.length > 1 || answer?.content?.length === 1).toBe(true);
});

it.each([
  ['cannot be read', async () => Promise.reject(new Error('offline'))],
  ['do not hold it yet', async () => [QUESTION]],
])('keeps the answer when the messages %s at the end', async (_when, answer) => {
  const { result, streams, read, send } = follow({ [CHAT]: [RUN] });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  await send(snapshot);
  await waitFor(() => expect(result.current?.content).toHaveLength(1));
  jest.spyOn(console, 'error').mockImplementation();
  read.mockImplementation(answer);
  await send({
    type: 'final',
    data: { final: true, reconcile: true, terminalStatus: 'complete', generationCreatedAt: 1_000 },
  } as unknown as ChatEvent);
  await waitFor(() => expect(read).toHaveBeenCalled());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 1_300)));
  expect(result.current?.content).toHaveLength(1);
});

it('looks again for the error of a failed run, which is stored after its end is told', async () => {
  const { streams, read, send, drawn } = follow({ [CHAT]: [RUN] });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  await send(snapshot);
  await waitFor(() => expect(drawn.at(-1)?.answer?.content).toHaveLength(1));
  drawn.length = 0;
  read.mockResolvedValueOnce([QUESTION]);
  await send({ type: 'error', data: { error: 'failed' } } as unknown as ChatEvent);
  await waitFor(() => expect(drawn.at(-1)?.messages).toEqual([QUESTION, STORED]));
  expect(read).toHaveBeenCalledTimes(2);
  for (const { answer, messages } of drawn)
    expect(messages.length > 1 || answer?.content?.length === 1).toBe(true);
});

it('says that the run waits, with the page to answer on, until it goes on', async () => {
  const { result, streams, review, send } = follow({ [CHAT]: [RUN] });
  review.mockResolvedValue({
    responseId: RUN,
    status: 'in_progress',
    canSubmitDecision: true,
    pendingAction: pause,
  });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  await send(snapshot);
  await waitFor(() => expect(result.current?.content).toHaveLength(1));
  expect(result.current?.waiting).toBeUndefined();
  expect(review).not.toHaveBeenCalled();

  await send({ type: 'pending_action', data: pause } as unknown as ChatEvent);
  await waitFor(() =>
    expect(result.current?.waiting).toEqual({
      payload: pause.payload,
      href: expect.stringMatching(/\/responses\/resp_1\/review$/),
    }),
  );
  expect(result.current?.content).toHaveLength(1);

  await send({
    type: 'step',
    data: { event: 'on_run_step_completed', data: { result: { id: 'step_1', index: 1 } } },
  } as unknown as ChatEvent);
  await waitFor(() => expect(result.current?.waiting).toBeUndefined());
});

it('does not say so once the request can no longer be answered', async () => {
  const { result, streams, review, send } = follow({ [CHAT]: [RUN] });
  review.mockResolvedValue({ responseId: RUN, status: 'in_progress', canSubmitDecision: false });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  await send({ type: 'pending_action', data: pause } as unknown as ChatEvent);
  await waitFor(() => expect(review).toHaveBeenCalled());
  await act(async () => undefined);
  expect(result.current?.waiting).toBeUndefined();
});

it('stops only a run that its owner can stop, through its own route', async () => {
  const others = follow({ [CHAT]: [RUN] }, ['resp_2']);
  await waitFor(() => expect(others.streams).toHaveLength(1));
  expect(others.result.current?.stop).toBeUndefined();
  others.unmount();

  const { result } = follow({ [CHAT]: [RUN] }, [RUN]);
  const post = jest.spyOn(request, 'post').mockRejectedValueOnce(new Error('offline'));
  await waitFor(() => expect(result.current?.stop).toBeDefined());
  act(() => result.current?.stop?.run());
  await waitFor(() =>
    expect(result.current?.stop).toMatchObject({ isError: true, isPending: false }),
  );

  post.mockResolvedValueOnce({ id: RUN, status: 'cancelled' });
  act(() => result.current?.stop?.run());
  await waitFor(() =>
    expect(result.current?.stop).toMatchObject({ isError: false, isPending: true }),
  );
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[0][0]).toMatch(/\/api\/agents\/responses\/resp_1\/cancel$/);
});
