/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { PartMetadata, TMessageContentParts, ToolRating } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { MessagesHost } from '../../../react/messages/host';
import type { ChatContract } from '../../../react/chat/contract';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { createChatContract } from '../../../__fixtures__/chat';
import { ChatContext } from '../../../react/chat/context';
import { initEnglish } from '../../../__fixtures__/i18n';
import { MessageContext } from '../../../react/message';
import ActivityPhaseGroup from '../ActivityPhaseGroup';
import ToolCallGroup from '../ToolCallGroup';
import { Part } from '../../Part';

beforeAll(initEnglish);

const part = (
  rating: ToolRating | undefined,
  name = 'read_log_mcp_Tracker',
  args = '{"intent":"Read the log"}',
  rest: Partial<PartMetadata> = {},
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
    ...rest,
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

const GOOD: ToolRating = { verdict: 'yes', probability: 0.97 };

describe('the header above rated calls', () => {
  const group = (parts: TMessageContentParts[]) => (
    <ToolCallGroup
      parts={parts.map((each, idx) => ({ part: each, idx }))}
      isSubmitting={false}
      isLast={false}
      showThinking={false}
      lastContentIdx={parts.length - 1}
      renderPart={() => null}
    />
  );
  const phase = (parts: TMessageContentParts[]) => (
    <ActivityPhaseGroup
      labelPart={{
        type: ContentTypes.ACTIVITY_LABEL,
        activity_label: 'Looked into it',
        activity_label_type: 'phase',
      }}
      hasContent
      spanParts={parts}
    >
      {null}
    </ActivityPhaseGroup>
  );
  const html = (element: ReactElement) =>
    render(element).container.innerHTML.replace(/:r\w+:/g, '');

  it.each([
    ['a group', group],
    ['a phase', phase],
  ])('of %s looks as it does without ratings when all went well', (_name, header) => {
    const plain = html(header([part(undefined), part(undefined)]));
    expect(html(header([part(GOOD), part({ ...DOUBT, accepted: true })]))).toBe(plain);
  });

  it.each([
    ['a group', group],
    ['a phase', phase],
  ])('of %s counts the results in doubt, and no failed or stopped call', (_name, header) => {
    render(
      header([
        part(GOOD),
        part(DOUBT),
        part({ verdict: 'partly' }),
        part(DOUBT, undefined, undefined, { runStepStatus: 'failed' }),
        part(DOUBT, undefined, undefined, { runStepStatus: 'cancelled' }),
      ]),
    );
    expect(screen.getByText('2 to look at')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { expanded: false, name: /Tool results to look at: 2$/ }),
    ).toBeInTheDocument();
  });
});

describe('the row of a rated call', () => {
  const plain = (shown: TMessageContentParts) =>
    show(shown).container.innerHTML.replace(/:r\w+:/g, '');

  it('looks as it does without a rating when the result looks right', () => {
    expect(plain(part(GOOD))).toBe(plain(part(undefined)));
  });

  it.each<PartMetadata['runStepStatus']>(['failed', 'cancelled'])(
    'puts nothing on top of a %s call',
    (runStepStatus) => {
      const rest = { runStepStatus };
      expect(plain(part(DOUBT, undefined, undefined, rest))).toBe(
        plain(part(undefined, undefined, undefined, rest)),
      );
    },
  );

  it.each<[ToolRating, string]>([
    [GOOD, 'looks right, over 90% sure'],
    [{ verdict: 'yes', probability: 0.9 }, 'looks right, over 90% sure'],
    [{ verdict: 'yes', probability: 0.89 }, 'probably right'],
    [{ verdict: 'partly', probability: 0.51 }, 'probably right'],
    [{ verdict: 'yes' }, 'looks right'],
    [{ ...DOUBT, accepted: true }, 'looks right'],
  ])('says for %j, once it is open: "%s"', (rating, words) => {
    show(part(rating));
    expect(screen.queryByText(words)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]);
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it.each<[ToolRating, string]>([
    [DOUBT, 'The result was cut off before the part it needed.'],
    [{ verdict: 'yes', probability: 0.5 }, "The result doesn't show that this was done."],
    [{ verdict: 'no', reason: 'other' }, "The result doesn't show that this was done."],
    [
      { verdict: 'partly', probability: 0, reason: 'other' },
      "The result doesn't show that all of this was done.",
    ],
  ])('says for %j why it needs a look', (rating, words) => {
    show(part(rating));
    expect(screen.getByTestId('doubt-note')).toHaveTextContent(words);
  });
});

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
    expect(note).toHaveTextContent(
      /^Automatic check: The result was cut off before the part it needed\.$/,
    );
    expect(note).toHaveAccessibleName(/^Automatic check of ".+"$/);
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
