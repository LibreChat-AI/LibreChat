import React from 'react';
import { render, screen } from '@testing-library/react';
import { useLiveAskPauses } from '@librechat/chat/react';
import { AskUserQuestionProgress } from '@librechat/chat/components';
import type { LiveAskPauses } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import AskHost from '../AskHost';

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

const paused = (toolCallId: string): TMessage[] =>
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

const view = (messages: TMessage[] | null) => (
  <AskHost messages={messages} saveDrafts={false}>
    <AskUserQuestionProgress args='{"question":"Ready?"}' toolCallId="call-1" />
  </AskHost>
);

describe('AskHost live pauses', () => {
  test('hides the in-progress question in the draw that brings its pause', () => {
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

  test('hands on the same pauses while a reply grows around them', () => {
    const seen: (LiveAskPauses | null)[] = [];
    function Probe() {
      seen.push(useLiveAskPauses());
      return null;
    }
    const probe = (messages: TMessage[]) => (
      <AskHost messages={messages} saveDrafts={false}>
        <Probe />
      </AskHost>
    );
    const { rerender } = render(probe(paused('call-1')));
    rerender(probe(paused('call-1')));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });
});
