import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ContentTypes, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FullToolCall, PartMetadata, TMessage } from 'librechat-data-provider';
import type { ActiveSubagentPanel } from '@librechat/chat/react';
import { useForegroundRows, useSessionSubagentSelection } from '../foreground';

const selection: ActiveSubagentPanel = {
  host: 'conversation',
  parentConversationId: 'chat',
  parentMessageId: 'reply',
  toolCallId: 'reused-id',
  partIndex: 3,
  sessionPart: { stepId: 'chosen-step' },
  subagentType: 'self',
  initialProgress: 0,
  isSubmitting: true,
};

it.each([undefined, 3])(
  'separates stream identity from the saved position after compaction (streamed index %s)',
  async (streamedIndex) => {
    const queryClient = new QueryClient();
    const key = [QueryKeys.messages, 'chat'];
    const text = { type: ContentTypes.TEXT as const, text: 'Answer' };
    const call = (stepId: string, overrides: Partial<FullToolCall & PartMetadata> = {}) => ({
      type: ContentTypes.TOOL_CALL as const,
      tool_call: { name: 'subagent', id: 'reused-id', stepId, ...overrides },
    });
    const message: TMessage = {
      messageId: 'reply',
      conversationId: 'chat',
      parentMessageId: null,
      isCreatedByUser: false,
      text: '',
      content: [text, call('other-step'), text, call('chosen-step')],
    };
    queryClient.setQueryData(key, [message]);
    const { result, rerender } = renderHook(
      ({ submitting }) => useSessionSubagentSelection(selection, 'reply', submitting),
      {
        initialProps: { submitting: true },
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );
    expect(result.current).toMatchObject({ partIndex: 3, isSubmitting: true });

    act(() => {
      queryClient.setQueryData(key, [
        {
          ...message,
          content: [
            call('other-step'),
            {
              ...call('chosen-step', { subagentContentOmitted: true, progress: 1 }),
              agentId: 'agent-owner',
              streamedIndex,
            },
          ],
        },
      ]);
      rerender({ submitting: false });
    });
    await waitFor(() =>
      expect(result.current).toMatchObject({
        partIndex: 1,
        progressPartIndex: 3,
        isSubmitting: false,
        initialProgress: 1,
        contentPreview: { stepId: 'chosen-step', agentId: 'agent-owner' },
      }),
    );
  },
);

it.each([
  ['approve', 'completed'],
  ['reject', 'cancelled'],
  ['respond', 'cancelled'],
] as const)('lists a subagent call after %s as %s', (decision, status) => {
  const queryClient = new QueryClient();
  const message: TMessage = {
    messageId: 'reply',
    conversationId: 'chat',
    parentMessageId: null,
    isCreatedByUser: false,
    text: '',
    content: [
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          name: 'subagent',
          id: 'call-1',
          args: '{}',
          output: 'text',
          runStepStatus: 'completed',
          approval: { actionId: 'a', allowed_decisions: ['approve', 'reject'], decision },
        },
      },
    ],
  };
  queryClient.setQueryData([QueryKeys.messages, 'chat'], [message]);
  const { result } = renderHook(() => useForegroundRows('chat', 'reply', false, true), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  expect(result.current).toMatchObject([{ status }]);
});
