import { Constants, ContentTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { shouldShowUnfinishedNotice } from '../unfinished';

const reply = (fields: Partial<TMessage>): TMessage => ({
  messageId: 'reply',
  conversationId: 'chat',
  parentMessageId: 'prompt',
  isCreatedByUser: false,
  text: '',
  unfinished: true,
  ...fields,
});
const stopped = String(Constants.CANCELLED_FINISH_REASON);
const text: TMessage['content'] = [{ type: ContentTypes.TEXT, text: 'North led' }];
const tool: TMessage['content'] = [
  {
    type: ContentTypes.TOOL_CALL,
    tool_call: { id: 'call', name: 'run_query', args: '{}', type: 'tool_call', progress: 0.1 },
  },
];

describe('shouldShowUnfinishedNotice', () => {
  it.each([
    ['text', { content: text }],
    ['a tool call', { content: tool }],
    ['plain text', { text: 'North led' }],
  ])('adds nothing to %s that a person stopped', (_label, written) => {
    expect(shouldShowUnfinishedNotice(reply({ ...written, finish_reason: stopped }))).toBe(false);
  });

  it.each([
    ['no parts', []],
    ['an empty part', [{ type: ContentTypes.TEXT, text: '' }]],
  ] satisfies [string, TMessage['content']][])(
    'says so when it was stopped before the first word, with %s',
    (_label, content) => {
      expect(shouldShowUnfinishedNotice(reply({ content, finish_reason: stopped }))).toBe(true);
    },
  );

  it.each([
    ['nobody is known to have stopped', undefined],
    ['ran out of steps', String(Constants.TOOL_CALL_LIMIT_FINISH_REASON)],
    ['a content filter ended', String(Constants.CONTENT_FILTER_FINISH_REASON)],
    ['reached its length', 'length'],
  ])('keeps the notice under a reply that %s', (_label, finish_reason) => {
    for (const content of [text, tool]) {
      expect(shouldShowUnfinishedNotice(reply({ content, finish_reason }))).toBe(true);
    }
  });
});
