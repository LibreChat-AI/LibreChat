/**
 * @jest-environment jsdom
 */
import { ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { TMessageContentParts, ToolRating } from 'librechat-data-provider';
import type { MessagesHost } from '../../../react/messages/host';
import type { ChatContract } from '../../../react/chat/contract';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { createChatContract } from '../../../__fixtures__/chat';
import { ChatContext } from '../../../react/chat/context';
import { initEnglish } from '../../../__fixtures__/i18n';
import { MessageContext } from '../../../react/message';
import { ratedKind } from '../../../core/parts/marks';
import { useMarkText } from '../rating';
import CallMarks from '../CallMarks';
import { Part } from '../../Part';

beforeAll(initEnglish);

const words = (rating: ToolRating) => {
  const { result } = renderHook(() => useMarkText());
  return result.current({ kind: ratedKind(rating), rating });
};

describe('the words of a rating', () => {
  it.each<[ToolRating, string]>([
    [{ verdict: 'yes', probability: 0.97 }, 'looks right, over 90% sure'],
    [{ verdict: 'yes', probability: 0.9 }, 'looks right, over 90% sure'],
    [{ verdict: 'yes', probability: 0.89 }, 'probably right'],
    [{ verdict: 'yes', probability: 0.51 }, 'probably right'],
    [{ verdict: 'yes', probability: 0.5 }, 'probably worth a look'],
    [{ verdict: 'no', probability: 0.18 }, 'probably worth a look'],
    [{ verdict: 'no', probability: 0.04 }, 'worth a look, over 90% sure'],
    [{ verdict: 'partly', probability: 0.31 }, 'probably done in part'],
    [{ verdict: 'yes' }, 'looks right'],
    [{ verdict: 'partly' }, 'done in part'],
  ])('says for %j: "%s"', (rating, verdict) => {
    expect(words(rating).verdict).toBe(verdict);
  });

  it('gives a reason only for a call in doubt', () => {
    expect(words({ verdict: 'no', probability: 0.2, reason: 'cut_off' }).reason).toBe(
      'The result was cut off before the part it needed.',
    );
    expect(words({ verdict: 'no', probability: 0.8, reason: 'cut_off' }).reason).toBe('');
  });

  it.each<[ToolRating, string]>([
    [
      { verdict: 'no', probability: 0, reason: 'other' },
      "The result doesn't show that this was done.",
    ],
    [{ verdict: 'no', probability: 0 }, "The result doesn't show that this was done."],
    [
      { verdict: 'partly', probability: 0, reason: 'other' },
      "The result doesn't show that all of this was done.",
    ],
  ])('says what is missing when %j names no reason', (rating, reason) => {
    expect(words(rating).reason).toBe(reason);
  });
});

describe('the marks of a header', () => {
  const full = (ratings: ToolRating[]) => {
    const marks = ratings.map((rating, index) => ({
      key: String(index),
      title: 'Read the log',
      kind: ratedKind(rating),
      rating,
    }));
    const { container } = render(<CallMarks marks={marks} onOpen={() => undefined} />);
    return [...container.querySelectorAll('path[transform]')].map((path) =>
      path.getAttribute('transform')?.includes('scale(1)'),
    );
  };

  it('fills a mark only when its words say it is sure', () => {
    expect(
      full([
        { verdict: 'yes', probability: 0.9 },
        { verdict: 'yes', probability: 0.89 },
        { verdict: 'yes', probability: 0.51 },
        { verdict: 'no', probability: 0.04 },
        { verdict: 'no', probability: 0.3 },
        { verdict: 'yes' },
        { verdict: 'yes', probability: 0.6, accepted: true },
      ]),
    ).toEqual([true, false, false, true, false, true, true]);
  });

  it('always shows the half of a call done in part', () => {
    expect(full([{ verdict: 'partly', probability: 0.31 }, { verdict: 'partly' }])).toEqual([
      true,
      true,
    ]);
  });
});

const part = (
  rating: ToolRating,
  name = 'read_log_mcp_Tracker',
  args = '{"intent":"Read the log"}',
): TMessageContentParts => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    type: ToolCallTypes.TOOL_CALL,
    id: 'call',
    stepId: 'step',
    name,
    args,
    output: 'some text',
    progress: 1,
    runStepStatus: 'completed',
    rating,
  },
});
const DOUBT: ToolRating = { verdict: 'no', probability: 0.2, reason: 'cut_off' };

const show = (
  shown: TMessageContentParts,
  chat: Partial<ChatContract> | null = null,
  host: Partial<MessagesHost> = {},
) =>
  render(
    <ChatContext.Provider value={chat && createChatContract(chat)}>
      <MessagesHostProvider host={createMessagesHost(host)}>
        <MessageContext.Provider value={{ messageId: 'm', conversationId: 'c', isExpanded: false }}>
          <Part part={shown} isSubmitting={false} showCursor={false} isCreatedByUser={false} />
        </MessageContext.Provider>
      </MessagesHostProvider>
    </ChatContext.Provider>,
  );

describe('the note of a call in doubt', () => {
  it.each<[string, string]>([
    ['search_mcp_Tracker', '{"query":"invoice"}'],
    ['bash_tool', '{"command":"ls"}'],
    ['execute_code', '{"lang":"py","code":"print(1)"}'],
    ['read_file', '{"path":"notes.md"}'],
    ['create_file', '{"path":"notes.md","content":"text"}'],
    ['file_search', '{"query":"invoice"}'],
    ['skill', '{"skillName":"notes"}'],
    ['check_background_task', '{"task_id":"t"}'],
  ])('stands once, right under the row of %s', (name, args) => {
    show(part(DOUBT, name, args));
    const note = screen.getByTestId('doubt-note');
    expect(note).toHaveTextContent('The result was cut off before the part it needed.');
    expect(note.previousElementSibling?.querySelector('button')).not.toBeNull();
  });

  it('asks the agent to look again, and saves that the result is fine', () => {
    const ask = jest.fn();
    const accept = jest.fn();
    const useAcceptRating = jest.fn(() => accept);
    show(part(DOUBT), { ask }, { useAcceptRating });
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }));
    expect(ask.mock.calls[0][0].text).toBe(
      'Please look again at "Read the log". The result was cut off before the part it needed.',
    );
    fireEvent.click(screen.getByRole('button', { name: "It's fine" }));
    expect(useAcceptRating).toHaveBeenCalledWith('c', 'm');
    expect(accept).toHaveBeenCalledWith({ toolCallId: 'call', stepId: 'step' });
  });

  it('is gone once the reader found the result fine', () => {
    show(part({ ...DOUBT, accepted: true }), {});
    expect(screen.queryByTestId('doubt-note')).toBeNull();
  });

  it.each<[string, Partial<ChatContract> | null]>([
    ['no chat', null],
    ['a chat that can only be read', { readOnly: true }],
  ])('only gives the reason where there is %s', (_name, chat) => {
    show(part(DOUBT), chat, { useAcceptRating: () => jest.fn() });
    expect(screen.getByTestId('doubt-note')).toHaveTextContent('The result was cut off');
    expect(screen.queryByRole('button', { name: 'Look again' })).toBeNull();
    expect(screen.queryByRole('button', { name: "It's fine" })).toBeNull();
  });
});
