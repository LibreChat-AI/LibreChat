import React from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { activeGenerationCreatedAtByConvoId } from '@librechat/chat/react';
import type { ResumeSubmitTransport } from '../ApprovalContext';
import ApprovalProvider, {
  ResumeSubmitContext,
  useApprovalContext,
  useAskSubmitStatus,
  useResumeSubmit,
} from '../ApprovalContext';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { getCardDraftId, getDraft, setDraft } from '~/utils/drafts';
import { recordSavedApproval } from '~/utils/draftApproval';
import { ChatContext } from '~/Providers/ChatContext';

const mockApprovalMutate = jest.fn((_body: object) => new Promise<void>(() => undefined));
const mockAskMutate = jest.fn((_body: object) => new Promise<void>(() => undefined));
const getEphemeralAgent = jest.fn(() => ({ mcp: ['server'] }));

jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutateAsync: mockApprovalMutate }),
  useSubmitAskAnswerMutation: () => ({ mutateAsync: mockAskMutate }),
  useSubmitToolInputsMutation: () => ({ mutateAsync: jest.fn() }),
}));

const chatContextValue = {
  conversation: {
    conversationId: 'conversation-1',
    endpoint: 'agents',
    endpointType: 'custom',
    agent_id: 'agent-1',
    model: 'model-1',
    spec: 'spec-1',
    promptPrefix: 'be brief',
  },
  getMessages: () => [{ messageId: 'm1', content: [{ type: 'text', text: 'hi' }] }],
  setMessages: jest.fn(),
} as unknown as React.ContextType<typeof ChatContext>;

const createWrapper = (generationCreatedAt: number | null, queryClient = new QueryClient()) =>
  function ResumeWrapper({ children }: { children: React.ReactNode }) {
    const [jotaiStore] = React.useState(() => {
      const created = createStore();
      if (generationCreatedAt != null) {
        created.set(activeGenerationCreatedAtByConvoId('conversation-1'), generationCreatedAt);
      }
      return created;
    });
    return (
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotaiStore}>
          <ChatSettingsContext.Provider value={{ ...defaultChatSettings, getEphemeralAgent }}>
            <ChatContext.Provider value={chatContextValue}>
              <ApprovalProvider>{children}</ApprovalProvider>
            </ChatContext.Provider>
          </ChatSettingsContext.Provider>
        </JotaiProvider>
      </QueryClientProvider>
    );
  };

describe('app approval resume host', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('reads the current approval selection for both kinds of human input', () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(
      () => ({ approval: useApprovalContext(), resume: useResumeSubmit() }),
      { wrapper: createWrapper(1000, queryClient) },
    );

    act(() => {
      result.current.approval.registerToolCall('action-1', 'call-1');
      result.current.approval.setDecision('action-1', 'call-1', {
        tool_call_id: 'call-1',
        decision: 'approve',
      });
      recordSavedApproval(queryClient, 'conversation-1', 'ask');
      result.current.resume.submitToolApproval('action-1');
      recordSavedApproval(queryClient, 'conversation-1', 'fullAccess');
      result.current.resume.submitAskAnswer('ask-1', 'answer');
    });

    expect(mockApprovalMutate).toHaveBeenCalledWith(
      expect.objectContaining({ resumeCodeApprovalMode: 'ask' }),
    );
    expect(mockAskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ resumeCodeApprovalMode: 'fullAccess' }),
    );
  });

  test('sends conversation fields, the epoch and the ephemeral agent', () => {
    const { result } = renderHook(
      () => ({
        approval: useApprovalContext(),
        resume: useResumeSubmit(),
      }),
      { wrapper: createWrapper(1000) },
    );
    act(() => {
      result.current.approval.registerToolCall('action-1', 'call-1');
      result.current.approval.setDecision('action-1', 'call-1', {
        tool_call_id: 'call-1',
        decision: 'approve',
      });
      result.current.resume.submitToolApproval('action-1');
      result.current.resume.submitAskAnswer('ask-1', 'answer');
    });

    expect(mockApprovalMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conversation-1',
        generationCreatedAt: 1000,
        endpoint: 'agents',
        endpointType: 'custom',
        agent_id: 'agent-1',
        model: 'model-1',
        spec: 'spec-1',
        promptPrefix: 'be brief',
        ephemeralAgent: { mcp: ['server'] },
        actionId: 'action-1',
        decisions: [{ tool_call_id: 'call-1', decision: 'approve' }],
      }),
    );
    expect(mockAskMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conversation-1',
        generationCreatedAt: 1000,
        actionId: 'ask-1',
        answer: 'answer',
        ephemeralAgent: { mcp: ['server'] },
      }),
    );
  });

  test('omits the epoch when the client has not observed one', () => {
    const { result } = renderHook(() => useResumeSubmit(), { wrapper: createWrapper(null) });
    act(() => result.current.submitAskAnswer('ask-1', 'answer'));
    expect(mockAskMutate.mock.calls[0][0]).not.toHaveProperty('generationCreatedAt');
  });

  test('an explicit transport replaces the chat mutation until it is cleared', async () => {
    const first: ResumeSubmitTransport = {
      submitToolApproval: jest.fn(async () => {}),
      submitAskAnswer: jest.fn(async () => {}),
    };
    let transport: ResumeSubmitTransport | null = first;
    const ChatWrapper = createWrapper(1000);
    const { result, rerender } = renderHook(() => useResumeSubmit(), {
      wrapper: ({ children }) => (
        <ChatWrapper>
          <ResumeSubmitContext.Provider value={transport}>{children}</ResumeSubmitContext.Provider>
        </ChatWrapper>
      ),
    });
    await act(async () => result.current.submitAskAnswer('host-action', 'first'));
    expect(first.submitAskAnswer).toHaveBeenCalledWith('host-action', 'first');
    expect(mockAskMutate).not.toHaveBeenCalled();
    transport = null;
    rerender();
    act(() => result.current.submitAskAnswer('chat-action', 'ordinary'));
    expect(mockAskMutate).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'chat-action', answer: 'ordinary' }),
    );
  });

  test.each([
    ['decision', mockApprovalMutate],
    ['answer', mockAskMutate],
  ] as const)('keeps the text saved for a card until its %s is sent', async (kind, mutate) => {
    const id = getCardDraftId('conversation-1', 'action-1');
    setDraft({ id, value: 'typed words' });
    const { result } = renderHook(
      () => ({ approval: useApprovalContext(), resume: useResumeSubmit() }),
      { wrapper: createWrapper(1000) },
    );
    const decision = { tool_call_id: 'call-1', decision: 'reject' } as const;
    act(() => {
      result.current.approval.registerToolCall('action-1', 'call-1');
      result.current.approval.setDecision('action-1', 'call-1', decision);
    });
    const send = () => {
      const request = Promise.withResolvers<void>();
      mutate.mockReturnValueOnce(request.promise);
      act(() => {
        if (kind === 'answer') result.current.resume.submitAskAnswer('action-1', 'typed words');
        else result.current.resume.submitToolApproval('action-1');
      });
      expect(getDraft(id)).toBe('typed words');
      return request;
    };

    const refused = send();
    await act(async () => refused.reject({ response: { status: 503 } }));
    expect(getDraft(id)).toBe('typed words');

    const accepted = send();
    await act(async () => accepted.resolve());
    expect(getDraft(id)).toBeFalsy();
  });

  test('an answer refused after the chat was left can be sent again', async () => {
    let refuse: (error: unknown) => void = () => undefined;
    mockAskMutate.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (refuse = reject)),
    );
    const store = createStore();
    const Wrapper = createWrapper(1000);
    const open = () =>
      renderHook(() => ({ resume: useResumeSubmit(), ask: useAskSubmitStatus() }), {
        wrapper: ({ children }) => (
          <Wrapper>
            <JotaiProvider store={store}>{children}</JotaiProvider>
          </Wrapper>
        ),
      });
    const left = open();
    act(() => left.result.current.resume.submitAskAnswer('ask-left', 'answer'));
    left.unmount();
    await act(async () =>
      refuse({ response: { status: 503, data: { code: 'SERVER_NOT_READY' } } }),
    );

    const { result } = open();
    expect(result.current.ask.getAskStatus('ask-left')).toBe('unavailable');
    act(() => result.current.resume.submitAskAnswer('ask-left', 'answer'));
    expect(mockAskMutate).toHaveBeenCalledTimes(2);
  });

  test('clears waitingJobIds on success and keeps it on transient failure', async () => {
    let resolveAnswer: () => void = () => undefined;
    mockAskMutate.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveAnswer = resolve)),
    );
    const queryClient = new QueryClient();
    queryClient.setQueryData([QueryKeys.activeJobs], {
      activeJobIds: ['conversation-1', 'other-chat'],
      waitingJobIds: ['conversation-1', 'other-chat'],
    });
    const { result } = renderHook(() => useResumeSubmit(), {
      wrapper: createWrapper(1000, queryClient),
    });

    act(() => result.current.submitAskAnswer('ask-1', 'yes'));
    expect(
      queryClient.getQueryData<{ waitingJobIds?: string[] }>([QueryKeys.activeJobs])?.waitingJobIds,
    ).toEqual(['conversation-1', 'other-chat']);

    await act(async () => resolveAnswer());
    expect(
      queryClient.getQueryData<{ waitingJobIds?: string[] }>([QueryKeys.activeJobs])?.waitingJobIds,
    ).toEqual(['other-chat']);

    let rejectAnswer: (error: unknown) => void = () => undefined;
    mockAskMutate.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (rejectAnswer = reject)),
    );
    queryClient.setQueryData([QueryKeys.activeJobs], {
      activeJobIds: ['conversation-1'],
      waitingJobIds: ['conversation-1'],
    });
    act(() => result.current.submitAskAnswer('ask-2', 'yes'));
    await act(async () => rejectAnswer({ response: { status: 500 } }));
    expect(
      queryClient.getQueryData<{ waitingJobIds?: string[] }>([QueryKeys.activeJobs])?.waitingJobIds,
    ).toEqual(['conversation-1']);
  });

  test('cancels in-flight activeJobs polls on success and invalidates on 404/410 stale pause', async () => {
    const queryClient = new QueryClient();
    const cancelSpy = jest.spyOn(queryClient, 'cancelQueries');
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    queryClient.setQueryData([QueryKeys.activeJobs], {
      activeJobIds: ['conversation-1'],
      waitingJobIds: ['conversation-1'],
    });
    const { result } = renderHook(() => useResumeSubmit(), {
      wrapper: createWrapper(1000, queryClient),
    });

    mockAskMutate.mockResolvedValueOnce(undefined);
    await act(async () => {
      result.current.submitAskAnswer('ask-cancel', 'yes');
      await Promise.resolve();
    });
    expect(cancelSpy).toHaveBeenCalledWith([QueryKeys.activeJobs]);
    expect(
      queryClient.getQueryData<{ waitingJobIds?: string[] }>([QueryKeys.activeJobs])?.waitingJobIds,
    ).toEqual([]);

    for (const status of [404, 410]) {
      invalidateSpy.mockClear();
      mockAskMutate.mockRejectedValueOnce({ response: { status } });
      await act(async () => {
        result.current.submitAskAnswer(`ask-${status}`, 'yes');
        await Promise.resolve();
      });
      expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.activeJobs]);
    }
  });
});
