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

  it('gives the time as well, also on the same day, to a run that does not see it', () => {
    const body = { timezone: 'America/New_York' };
    expect(formatRunDateContext({ ...clock, body }, true)).toBe(
      '<context_update>\nCurrent date and time for this run: 2026-03-09 23:30:00 -04:00 (Monday)\n</context_update>',
    );
    expect(formatRunDateContext({ turnStartedAt: clock.turnStartedAt }, true)).toBeUndefined();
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
          endpoints: { agents: { promptMessageTimestamps: true } },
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

  it('states when each message was sent once the instructions of an agent hold the time of day', () => {
    const messages = [user('a', '2026-03-09T20:00:00.000Z'), reply('b'), user('c')];
    const req = {
      conversationCreatedAt: '2026-03-09T20:00:00.000Z',
      turnStartedAt: Date.parse('2026-03-09T20:05:00.000Z'),
      body: { timezone: 'UTC' },
    };
    const note = (statesTime: boolean) =>
      buildHistoryContextUpdates({ req, messages, agents: [{}, { ...dated[0], statesTime }] });

    expect(note(true).get(0)).toContain('Message sent: 2026-03-09 20:00:00 +00:00 (Monday)');
    expect(note(true).get(2)).toContain('Message sent: 2026-03-09 20:05:00 +00:00 (Monday)');
    expect(note(false).size).toBe(0);
  });

  it('adds nothing when no prompt states a date', () => {
    const messages = [user('a', '2026-03-09T20:00:00.000Z'), reply('b'), user('c')];
    const req = { turnStartedAt: Date.parse('2026-03-12T12:00:00.000Z'), body: {} };

    expect(buildHistoryContextUpdates({ req, messages, agents: [{}] }).size).toBe(0);
  });
});

describe('splitConversationContext', () => {
  const map = {
    [Tools.web_search]: 'Conversation Date & Time: anchor',
    [Tools.execute_code]: 'Workspace files',
    agent_temporal_instructions: 'Conversation started Monday.',
  };

  it('moves the conversation-dated entries out of the per-turn context', () => {
    expect(splitConversationContext(map)).toEqual({
      conversation: 'Conversation Date & Time: anchor\nConversation started Monday.',
      dynamic: { [Tools.execute_code]: 'Workspace files' },
    });
    expect(splitConversationContext({ [Tools.web_search]: '' })).toEqual({
      conversation: '',
      dynamic: {},
    });
  });
});
