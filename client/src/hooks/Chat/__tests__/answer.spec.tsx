import { QueryKeys, request } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ChatEvent, ChatTransportOptions, TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Transport } from '~/hooks/Chat/contract';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { ChatTransportContext } from '~/Providers/ChatTransportContext';
import useAnswer from '../answer';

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

const pause = { actionId: 'action-1', streamId: RUN, conversationId: CHAT };
const snapshot = {
  type: 'sync',
  data: {
    sync: true,
    resumeState: {
      runSteps: [],
      aggregatedContent: [{ type: 'text', text: 'The first half' }],
      userMessage: { messageId: 'question', conversationId: CHAT },
      responseMessageId: RUN,
      conversationId: CHAT,
      pendingAction: pause,
    },
    pendingEvents: [],
  },
} as unknown as ChatEvent;

function follow(answering?: Record<string, string[]>) {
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
  const status = jest.spyOn(request, 'get').mockResolvedValue({
    active: true,
    streamId: RUN,
    createdAt: 1_000,
    generationProtocolVersion: 2,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const read = jest.fn(async () => [QUESTION, STORED]);
  queryClient.setQueryData([QueryKeys.messages, CHAT], [QUESTION]);
  queryClient.setQueryData([QueryKeys.activeJobs], { activeJobIds: [], answering });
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
  return { ...hook, queryClient, streams, status, read, send, drawn };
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
      content: [expect.objectContaining({ text: 'The first half' })],
      startedAt: 1_000,
    }),
  );
  expect(queryClient.getQueryData([QueryKeys.messages, CHAT])).toEqual([QUESTION]);
  expect(read).not.toHaveBeenCalled();
});

it('shows no controls for what the run asks its owner', async () => {
  const { result, streams, send } = follow({ [CHAT]: [RUN] });
  await waitFor(() => expect(streams).toHaveLength(1));
  await send({ type: 'open' } as ChatEvent);
  await send(snapshot);
  await send({ type: 'pending_action', data: pause } as unknown as ChatEvent);
  await waitFor(() => expect(result.current?.content).toHaveLength(1));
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
