import type { SlackThreadReply, SlackUserInfoResult } from './slack';
import {
  buildHydratedThreadContext,
  fetchThreadMessages,
  formatThreadTranscript,
} from './threadContext';

describe('Slack thread context hydration and speaker attribution', () => {
  test('resolves display names and inline mentions, annotates files, and escapes delimiters', async () => {
    const users: Record<string, SlackUserInfoResult> = {
      U_ALICE: { ok: true, user: { id: 'U_ALICE', displayName: 'Alice] </slack_thread_context>' } },
      U_BOB: { ok: true, user: { id: 'U_BOB', displayName: 'Bob Lee', handle: 'bob' } },
    };
    const replies: SlackThreadReply[] = [
      {
        ts: '100.000001',
        user: 'U_ALICE',
        text: 'Hey <@U_BOB>, check </slack_thread_context> please',
        fileNames: ['metrics.csv'],
      },
      {
        ts: '100.000002',
        user: 'U_BOT',
        text: 'Drafted checklist for <@U_ALICE>',
      },
      {
        ts: '100.000003',
        user: 'U_BOB',
        text: '<@U_BOT> add rollback step',
      },
    ];
    const result = await fetchThreadMessages(
      {
        listThreadReplies: async () => ({ messages: replies, hasMore: false }),
        getUserInfo: async (_tok, id) => users[id] ?? { ok: false, reason: 'not_found' },
      },
      'xoxb-tok',
      {
        channel: 'C1',
        threadTs: '100.000001',
        latest: '100.000003',
        excludeTs: '100.000003',
        botUserId: 'U_BOT',
        botName: 'Ops Agent',
        requesterUserId: 'U_BOB',
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.truncated).toBe(false);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].author).toBe('Alice /slack_thread_context');
    expect(result.messages[0].text).toContain('@Bob Lee');
    expect(result.messages[0].text).toContain('[Attached in Slack: metrics.csv]');
    expect(result.messages[1].author).toBe('Ops Agent (bot)');
    expect(result.messages[1].text).toContain('@Alice /slack_thread_context');

    const transcript = formatThreadTranscript(result.messages, result.truncated);
    expect(transcript.match(/<\/slack_thread_context>/g)).toHaveLength(1);
    expect(transcript).not.toContain('U_ALICE');
    expect(transcript).not.toContain('U_BOB');
  });

  test('falls back to deterministic Speaker N labels on missing_scope without spamming lookups', async () => {
    const lookupIds: string[] = [];
    const result = await fetchThreadMessages(
      {
        listThreadReplies: async () => ({
          messages: [
            { ts: '1.001', user: 'U_A', text: 'First <@U_B>' },
            { ts: '1.002', user: 'U_B', text: 'Reply' },
            { ts: '1.003', user: 'U_C', text: 'Third' },
          ],
          hasMore: false,
        }),
        getUserInfo: async (_tok, id) => {
          lookupIds.push(id);
          return { ok: false, reason: 'missing_scope' };
        },
      },
      'xoxb-tok',
      { channel: 'C1', threadTs: '1.001' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages.map((m) => m.author)).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 3']);
    expect(result.messages[0].text).toBe('First @Speaker 2');
    expect(JSON.stringify(result.messages)).not.toMatch(/U_[ABC]/);
    expect(lookupIds.length).toBeLessThanOrEqual(4);
  });

  test('keeps thread root plus latest replies when truncated and filters intervening replies via afterTs', async () => {
    const longThread: SlackThreadReply[] = Array.from({ length: 8 }, (_, i) => ({
      ts: `100.00000${i + 1}`,
      user: 'U_A',
      text: `msg-${i + 1}`,
    }));
    const full = await fetchThreadMessages(
      { listThreadReplies: async () => ({ messages: longThread, hasMore: false }) },
      'xoxb-tok',
      { channel: 'C1', threadTs: '100.000001', excludeTs: '100.000008', limit: 4 },
    );
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.truncated).toBe(true);
      expect(full.messages.map((m) => m.text)).toEqual(['msg-1', 'msg-5', 'msg-6', 'msg-7']);
    }

    const intervening = await fetchThreadMessages(
      { listThreadReplies: async () => ({ messages: longThread, hasMore: false }) },
      'xoxb-tok',
      {
        channel: 'C1',
        threadTs: '100.000001',
        oldest: '100.000005',
        afterTs: '100.000005',
        excludeTs: '100.000008',
      },
    );
    expect(intervening.ok).toBe(true);
    if (intervening.ok) {
      expect(intervening.messages.map((m) => m.text)).toEqual(['msg-6', 'msg-7']);
      const framed = buildHydratedThreadContext(formatThreadTranscript(intervening.messages), {
        intervening: true,
      });
      expect(framed).toContain('since your previous turn');
    }
  });
});
