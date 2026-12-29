import React from 'react';
import { render, screen } from '@testing-library/react';
import { AskUserQuestionProgress } from '@librechat/chat/components';
import {
  useAskAnswerHost,
  useLiveAskPauses,
  useDrawnAskPauses,
  LiveAskPausesContext,
} from '@librechat/chat/react';
import type { LiveAskPauses } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import { ChatContext } from '~/Providers/ChatContext';
import AskHost from '../AskHost';

let mockPauses = { ids: [] as string[], hasUnattributed: false };

jest.mock('~/data-provider', () => ({
  useCachedMessages: () => ({ data: mockPauses }),
}));

function renderProgress(toolCallId: string) {
  return render(
    <ChatContext.Provider value={{ conversation: { conversationId: 'conversation-1' } } as never}>
      <AskHost saveDrafts={false}>
        <AskUserQuestionProgress args='{"question":"Which environment?"}' toolCallId={toolCallId} />
      </AskHost>
    </ChatContext.Provider>,
  );
}

describe('AskHost live pauses', () => {
  beforeEach(() => {
    mockPauses = { ids: [], hasUnattributed: false };
  });

  test('updates mounted progress cards when the conversation pause changes', () => {
    const view = () => (
      <AskHost saveDrafts={false}>
        <AskUserQuestionProgress args='{"question":"Ready?"}' toolCallId="call-1" />
      </AskHost>
    );
    const { rerender } = render(view());
    expect(screen.getByText('Ready?')).toBeInTheDocument();
    mockPauses = { ids: ['call-1'], hasUnattributed: false };
    rerender(view());
    expect(screen.queryByText('Ready?')).not.toBeInTheDocument();
    mockPauses = { ids: [], hasUnattributed: false };
    rerender(view());
    expect(screen.getByText('Ready?')).toBeInTheDocument();
  });

  test('shows the in-progress question the conversation has not opened yet', () => {
    renderProgress('call-1');
    expect(screen.getByText('Which environment?')).toBeInTheDocument();
  });

  test('hides the card once this call is the live pause', () => {
    mockPauses = { ids: ['call-1'], hasUnattributed: false };
    const { container } = renderProgress('call-1');
    expect(container).toBeEmptyDOMElement();
  });
});

describe('useDrawnAskPauses', () => {
  const reply = (content: TMessage['content']): TMessage[] => [
    {
      messageId: 'reply-1',
      parentMessageId: 'prompt-1',
      conversationId: 'conversation-1',
      text: '',
      isCreatedByUser: false,
      content,
    },
  ];
  const paused = (toolCallId: string) =>
    reply([
      {
        type: 'ask_user_question',
        ask_user_question: {
          actionId: 'action-1',
          question: { question: 'Ready?' },
          tool_call_id: toolCallId,
        },
      },
    ]);
  /** Provides the pauses as the chat's screen does. */
  function DrawnList({
    messages,
    children,
  }: {
    messages: TMessage[] | null;
    children: React.ReactNode;
  }) {
    return (
      <LiveAskPausesContext.Provider value={useDrawnAskPauses(messages)}>
        {children}
      </LiveAskPausesContext.Provider>
    );
  }
  const view = (messages: TMessage[] | null) => (
    <AskHost saveDrafts={false}>
      <DrawnList messages={messages}>
        <AskUserQuestionProgress args='{"question":"Ready?"}' toolCallId="call-1" />
      </DrawnList>
    </AskHost>
  );

  beforeEach(() => {
    mockPauses = { ids: [], hasUnattributed: false };
  });

  test('hides the in-progress question in the draw that brings its pause, before the cache tells the pane', () => {
    const { rerender } = render(view(reply([])));
    expect(screen.getByText('Ready?')).toBeInTheDocument();
    rerender(view(paused('call-1')));
    expect(screen.queryByText('Ready?')).not.toBeInTheDocument();
    rerender(view(reply([])));
    expect(screen.getByText('Ready?')).toBeInTheDocument();
  });

  test('keeps the in-progress question while another call is paused, or none is loaded', () => {
    const { rerender } = render(view(null));
    expect(screen.getByText('Ready?')).toBeInTheDocument();
    rerender(view(paused('call-2')));
    expect(screen.getByText('Ready?')).toBeInTheDocument();
  });

  test.each([true, false])(
    'hands on saveDrafts=%s, and the same pauses while a reply grows around them',
    (saveDrafts) => {
      const seen: { saveDrafts: boolean; pauses: LiveAskPauses | null }[] = [];
      function Probe() {
        seen.push({ saveDrafts: useAskAnswerHost(), pauses: useLiveAskPauses() });
        return null;
      }
      const probe = (messages: TMessage[]) => (
        <AskHost saveDrafts={saveDrafts}>
          <DrawnList messages={messages}>
            <Probe />
          </DrawnList>
        </AskHost>
      );
      const { rerender } = render(probe(paused('call-1')));
      rerender(probe(paused('call-1')));
      expect(seen).toHaveLength(2);
      expect(seen[1].saveDrafts).toBe(saveDrafts);
      expect(seen[1].pauses).toBe(seen[0].pauses);
    },
  );
});
