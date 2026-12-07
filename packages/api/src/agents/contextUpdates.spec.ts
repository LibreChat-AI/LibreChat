import { ContentTypes, Tools, replaceSpecialVars } from 'librechat-data-provider';
import type { ContextUpdateMessage } from './contextUpdates';

import {
  formatRunDateContext,
  splitConversationContext,
  createHistoryContextNote,
  findSummaryBoundaryIndex,
} from './contextUpdates';

function buildHistoryContextUpdates(input: Parameters<typeof createHistoryContextNote>[0]) {
  const note = createHistoryContextNote(input);
  const updates = new Map<number, string>();
  input.messages.forEach((message, index) => {
    const text = note?.(message, index);
    if (text != null) updates.set(index, text);
  });
  return updates;
}

const stable = { endpoints: { agents: { promptCache: { stableContext: true } } } };
const dated = [{ dynamicToolContextMap: { [Tools.web_search]: 'Conversation Date & Time' } }];

const user = (messageId: string, createdAt?: string): ContextUpdateMessage => ({
  messageId,
  isCreatedByUser: true,
  createdAt,
});
const reply = (messageId: string): ContextUpdateMessage => ({ messageId, isCreatedByUser: false });

const build = (
  messages: ContextUpdateMessage[],
  timezone?: string,
  conversationCreatedAt = '2026-03-09T20:00:00.000Z',
) =>
  buildHistoryContextUpdates({
    req: {
      config: stable,
      conversationCreatedAt,
      turnStartedAt: Date.parse('2026-03-12T12:00:00.000Z'),
      body: { timezone },
    },
    messages,
    agents: dated,
  });

describe('formatRunDateContext', () => {
  const clock = {
    conversationCreatedAt: '2026-03-09T20:00:00.000Z',
    turnStartedAt: Date.parse('2026-03-10T03:30:00.000Z'),
  };

  it('only adds a reminder when the trusted turn start is on a different local day', () => {
    expect(
      formatRunDateContext({ ...clock, body: { timezone: 'America/New_York' } }),
    ).toBeUndefined();
    expect(formatRunDateContext({ ...clock, body: { timezone: 'UTC' } })).toBe(
      '<context_update>\nCurrent date for this run: 2026-03-10 (Tuesday)\n</context_update>',
    );
    expect(formatRunDateContext({ turnStartedAt: clock.turnStartedAt })).toBeUndefined();
  });
});

describe('buildHistoryContextUpdates', () => {
  it('announces a change of the local date, not of the UTC date', () => {
    const messages = [
      user('a', '2026-03-09T20:00:00.000Z'),
      reply('b'),
      /** 23:30 in New York, still March 9 there */
      user('c', '2026-03-10T03:30:00.000Z'),
      reply('d'),
      user('e', '2026-03-10T14:00:00.000Z'),
    ];

    const updates = build(messages, 'America/New_York');

    expect([...updates.keys()]).toEqual([4]);
    expect(updates.get(4)).toBe(
      '<context_update>\nCurrent date changed to: 2026-03-10 (Tuesday)\n</context_update>',
    );
    expect([...build(messages, 'UTC').keys()]).toEqual([2]);
  });

  it('falls back to the server zone for an invalid timezone, as the prompt variables do', () => {
    const messages = [user('a', '2026-03-09T20:00:00.000Z'), reply('b'), user('c')];

    expect(build(messages, 'Not/AZone')).toEqual(build(messages, undefined));
    expect(build(messages, undefined).get(2)).toContain('Current date changed to: 2026-03-12');
  });

  it('dates the unsaved current message by the turn start and skips invalid times', () => {
    const messages = [user('a', 'not a date'), reply('b'), user('c')];

    const updates = build(messages, 'UTC');

    expect([...updates.keys()]).toEqual([2]);
  });

  it.each([
    ['UTC'],
    ['America/New_York'],
    ['Asia/Kathmandu'],
    ['Australia/Lord_Howe'],
    ['Not/AZone'],
    [undefined],
  ])('renders the dates and times the prompt variables render in %s', (timezone) => {
    /** Across a DST change, both sides of midnight, and a year boundary */
    const times = [
      '2026-03-08T06:59:59.000Z',
      '2026-03-08T07:00:00.000Z',
      '2026-03-09T03:30:00.000Z',
      '2026-10-04T15:30:00.000Z',
      '2026-12-31T23:59:59.000Z',
      '2027-01-01T00:00:00.000Z',
    ];
    const messages = times.flatMap((createdAt, i) => [user(`u${i}`, createdAt), reply(`r${i}`)]);

    const updates = buildHistoryContextUpdates({
      req: {
        config: {
          endpoints: {
            agents: { promptCache: { stableContext: true }, promptMessageTimestamps: true },
          },
        },
        conversationCreatedAt: '2026-03-01T00:00:00.000Z',
        turnStartedAt: Date.parse('2027-01-02T00:00:00.000Z'),
        body: { timezone },
      },
      messages,
      agents: dated,
    });

    let lastDate = replaceSpecialVars({
      text: '{{current_date}}',
      now: '2026-03-01T00:00:00.000Z',
      timezone,
    });
    times.forEach((now, i) => {
      const date = replaceSpecialVars({ text: '{{current_date}}', now, timezone });
      const datetime = replaceSpecialVars({ text: '{{current_datetime}}', now, timezone });
      const lines = date !== lastDate ? [`Current date changed to: ${date}`] : [];
      lastDate = date;
      lines.push(`Message sent: ${datetime}`);
      expect(updates.get(i * 2)).toBe(`<context_update>\n${lines.join('\n')}\n</context_update>`);
    });
  });

  it('restarts the comparison from the conversation start after a summary', () => {
    const messages: ContextUpdateMessage[] = [
      user('a', '2026-03-10T09:00:00.000Z'),
      {
        messageId: 'b',
        isCreatedByUser: false,
        content: [{ type: ContentTypes.SUMMARY, text: 'Earlier talk' }],
      },
      user('c', '2026-03-10T10:00:00.000Z'),
    ];

    expect(findSummaryBoundaryIndex(messages)).toBe(1);
    expect([...build(messages, 'UTC').keys()]).toEqual([2]);
  });

  it('adds nothing when neither setting is on or no prompt states a date', () => {
    const messages = [user('a', '2026-03-09T20:00:00.000Z'), reply('b'), user('c')];
    const req = { turnStartedAt: Date.parse('2026-03-12T12:00:00.000Z'), body: {} };

    expect(buildHistoryContextUpdates({ req, messages, agents: dated }).size).toBe(0);
    expect(
      buildHistoryContextUpdates({ req: { ...req, config: stable }, messages, agents: [{}] }).size,
    ).toBe(0);
  });
});

describe('splitConversationContext', () => {
  const map = {
    [Tools.web_search]: 'Conversation Date & Time: anchor',
    [Tools.execute_code]: 'Workspace files',
    agent_temporal_instructions: 'Conversation started Monday.',
  };

  it('leaves the whole map dynamic without stableContext', () => {
    expect(splitConversationContext(map, false)).toEqual({ conversation: '', dynamic: map });
    expect(splitConversationContext(undefined, true)).toEqual({
      conversation: '',
      dynamic: undefined,
    });
  });

  it('moves the conversation-dated entries out of the per-turn context', () => {
    expect(splitConversationContext(map, true)).toEqual({
      conversation: 'Conversation Date & Time: anchor\nConversation started Monday.',
      dynamic: { [Tools.execute_code]: 'Workspace files' },
    });
    expect(splitConversationContext({ [Tools.web_search]: '' }, true)).toEqual({
      conversation: '',
      dynamic: {},
    });
  });
});
