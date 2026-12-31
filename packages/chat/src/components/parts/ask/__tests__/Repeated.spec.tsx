/** @jest-environment jsdom */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import {
  ASK_USER_DECLINED_ANSWER,
  collectLiveAskToolCallIds,
  resolveAskUserQuestionPart,
} from '../../../../core/parts/questions';
import { AskAnswerHostProvider, useDrawnAskPauses } from '../../../../react/parts/ask';
import { createMessagePartsHost } from '../../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../../react/host';
import { initEnglish } from '../../../../__fixtures__/i18n';
import ToolCallGroup from '../../ToolCallGroup';
import { Part } from '../../../Part';

beforeAll(initEnglish);

function pause(actionId: string, id: string, stepId?: string) {
  const question = { question: 'Which region?' };
  const call = {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      name: 'ask_user_question',
      id,
      stepId,
      args: question,
      output: '',
    },
  } as const;
  const message: TMessage = {
    messageId: actionId,
    conversationId: 'chat',
    parentMessageId: null,
    isCreatedByUser: false,
    text: '',
    content: [
      call,
      {
        type: 'ask_user_question',
        ask_user_question: { actionId, tool_call_id: id, question },
      },
    ],
  };
  return { call, message };
}

it('leaves a repeated question to the interactive card in the side chat', () => {
  const first = pause('first', 'side', 'step-1');
  resolveAskUserQuestionPart(first.message, 'first', 'Europe');
  const { call, message } = pause('second', 'side', 'step-2');
  function SideChat() {
    const pauses = useDrawnAskPauses([message]);
    return (
      <AskAnswerHostProvider saveDrafts={false} liveAskPauses={pauses}>
        <Part part={call} isSubmitting isCreatedByUser={false} showCursor={false} />
      </AskAnswerHostProvider>
    );
  }
  const host = createMessagePartsHost();
  const view = render(
    <MessagePartsHostProvider host={host}>
      <SideChat />
    </MessagePartsHostProvider>,
  );
  expect(screen.queryByText('Europe')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Asked/ })).not.toBeInTheDocument();
  view.rerender(
    <MessagePartsHostProvider host={host}>
      <Part part={first.call} isSubmitting isCreatedByUser={false} showCursor={false} />
    </MessagePartsHostProvider>,
  );
  expect(screen.getByText('Europe')).toBeInTheDocument();
});

it('reads a saved question without an action or step from its own output', () => {
  const first = pause('earlier', 'history');
  resolveAskUserQuestionPart(first.message, 'earlier', 'Europe');
  const { call } = pause('later', 'history');
  const saved = (output: string) => (
    <MessagePartsHostProvider host={createMessagePartsHost()}>
      <Part
        part={{ ...call, tool_call: { ...call.tool_call, output } }}
        isSubmitting={false}
        isCreatedByUser={false}
        showCursor={false}
      />
    </MessagePartsHostProvider>
  );
  const view = render(saved(''));
  expect(screen.getByText('No answer was given')).toBeInTheDocument();
  view.rerender(saved('Asia'));
  expect(screen.getByText('Asia')).toBeInTheDocument();
});

it('keeps a mixed group open and waiting for the new question in the main chat', () => {
  const first = pause('skip', 'main');
  resolveAskUserQuestionPart(first.message, 'skip', ASK_USER_DECLINED_ANSWER);
  const { call, message } = pause('next', 'main');
  const lookup = {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      name: 'lookup',
      id: 'lookup',
      args: {},
      output: 'done',
    },
  } as const;
  render(
    <MessagePartsHostProvider host={createMessagePartsHost()}>
      <AskAnswerHostProvider
        saveDrafts={false}
        liveAskPauses={collectLiveAskToolCallIds([message])}
      >
        <ToolCallGroup
          parts={[
            { part: lookup, idx: 0 },
            { part: call, idx: 1 },
          ]}
          isSubmitting
          followedByAnswer
          isLast={false}
          showThinking={false}
          renderPart={() => null}
          lastContentIdx={2}
        />
      </AskAnswerHostProvider>
    </MessagePartsHostProvider>,
  );
  expect(
    screen.getByRole('button', { name: /^Ran 1 action, 1 waiting, lookup, Question/ }),
  ).toHaveAttribute('aria-expanded', 'true');
});
