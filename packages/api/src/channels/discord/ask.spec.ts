import {
  applyDiscordAskMemoryPolicy,
  discordAskAnswer,
  discordAskTurn,
  parseDiscordAskOptions,
} from './ask';
import { asTurn } from '~/agents/chat/turn.helper';

describe('fresh Discord agent conversations', () => {
  const key = Buffer.alloc(32, 1);
  const event = { applicationId: '123456789012345678', eventId: '234567890123456789' };
  const question = 'What causes a lunar eclipse?';

  it('uses the normal new-conversation path and puts only the current prompt in the turn', () => {
    const first = discordAskTurn(key, event, question);
    const next = discordAskTurn(key, { ...event, eventId: '345678901234567890' }, 'Explain tides');
    expect(first).toEqual({
      conversationId: 'new',
      text: question,
      title: 'Discord: ' + question,
      clientRequestId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(next.conversationId).toBe('new');
    expect(next.clientRequestId).not.toBe(first.clientRequestId);
    expect(JSON.stringify(next)).not.toContain(question);
    expect(JSON.stringify(first)).not.toContain(event.eventId);
  });

  it('uses the same opaque request key on replay and keeps different applications separate', () => {
    const first = discordAskTurn(key, event, question);
    expect(discordAskTurn(key, event, question)).toEqual(first);
    expect(
      discordAskTurn(key, { ...event, applicationId: '456789012345678901' }, question)
        .clientRequestId,
    ).not.toBe(first.clientRequestId);
  });
});

describe('signed ask options', () => {
  const prompt = { name: 'prompt', type: 3, value: ' Explain eclipses ' };
  const publish = { name: 'public', type: 5, value: true };
  it('defaults to private and accepts an explicit public boolean in either position', () => {
    expect(parseDiscordAskOptions([prompt])).toEqual({ prompt: 'Explain eclipses', public: false });
    expect(parseDiscordAskOptions([publish, prompt])).toEqual({
      prompt: 'Explain eclipses',
      public: true,
    });
  });
  it.each([
    [prompt, prompt],
    [publish],
    [prompt, { ...publish, value: 'true' }],
    [{ ...prompt, value: ' ' }],
    [prompt, { ...publish, name: 'tenant' }],
  ])('rejects ambiguous or malformed options', (...options) => {
    expect(parseDiscordAskOptions(options)).toBeNull();
  });
});

describe('Discord answer projection', () => {
  const continuation = new URL('https://chat.example.test/c/385e4782-1725-4e79-a81d-dbdfd80cb3a6');
  it.each(['tool approval', 'interactive question'])(
    'publishes only the link for a pending %s',
    (detail) => {
      expect(discordAskAnswer(detail, continuation, 'input')).toEqual({
        content: 'Respond in LibreChat: <' + continuation.href + '>',
      });
    },
  );
  it('delivers a continuation when only the URL fits in the message', () => {
    const url = new URL(continuation.href.padEnd(1966, 'a'));
    expect(discordAskAnswer('', url, true)).toEqual({ content: '<' + url.href + '>' });

    expect(discordAskAnswer('Done', url, true)).toEqual({ content: 'Done\n\n<' + url.href + '>' });

    const full = new URL(continuation.href.padEnd(1998, 'a'));
    expect(discordAskAnswer('details', full, true)).toEqual({
      content: '<' + full.href + '>',
      attachment: 'details',
    });
  });
  it('keeps code and addresses verbatim, since replies allow no mentions', () => {
    const text = 'Write to `ops@example.com` or run `npm i @scope/pkg`';
    expect(discordAskAnswer(text, continuation, false)).toEqual({ content: text });
  });
  it('says a visual in words, and keeps a block that has none', () => {
    const url = new URL('https://chat.example.com/c/1');
    const block = { kind: 'bar', title: 'Costs', summary: 'Hosting costs most.', x: ['Hosting'] };
    const visual = JSON.stringify({ ...block, series: [{ name: '2026', values: [1200] }] });
    expect(discordAskAnswer(`See:\n\n\`\`\`visual\n${visual}\n\`\`\``, url, false)).toEqual({
      content:
        'See:\n\n**Costs**\n\nHosting costs most.\n\n|  | 2026 |\n| --- | --- |\n| Hosting | 1,200 |',
    });
    expect(discordAskAnswer('```visual\nnot json\n```', url, false)).toEqual({
      content: '```\nnot json\n```',
    });
  });

  it('compares the Markdown attachment size in UTF-8 bytes at the signed limit', () => {
    const text = '🌘'.repeat(1200);
    const bytes = Buffer.byteLength(text);
    expect(discordAskAnswer(text, continuation, false, bytes).attachment).toBe(text);
    const over = discordAskAnswer(text, continuation, false, bytes - 1);
    expect(over.attachment).toBeUndefined();
    expect(over.content).toContain('Read full answer in LibreChat: <' + continuation.href + '>');
    expect(over.content.length).toBeLessThanOrEqual(2000);
  });
  it('splits a long answer into a bounded preview and a complete attachment including at the cutoff', () => {
    const answer = '🌘'.repeat(2500);
    const result = discordAskAnswer(answer, continuation, true);
    expect(result.attachment).toBe(answer);
    expect(result.content.length).toBeLessThanOrEqual(2000);
    expect(result.content).toContain(
      'Open the conversation in LibreChat: <' + continuation.href + '>',
    );
    expect(result.content).not.toContain('�');
  });
});

describe('Discord request-local memory policy', () => {
  it('requires a verified trigger and reapplies the opt-out on a trusted resumed job', () => {
    const req = {
      ...asTurn({ triggered: false }),
      user: { personalization: { memories: true } },
      body: { agentTrigger: { event: { type: 'discord.ask', source: { type: 'discord' } } } },
    };
    applyDiscordAskMemoryPolicy(req);
    expect(req.user.personalization.memories).toBe(true);
    applyDiscordAskMemoryPolicy(req, {
      delivery: { event: { id: 'opaque', type: 'discord.ask', occurredAt: 1 } },
    });
    expect(req.user.personalization.memories).toBe(false);
  });
  it.each([false, true])(
    'disables personal memory for public=%s without changing stored preferences',
    (visible) => {
      const user = { personalization: { memories: true } };
      const req = {
        ...asTurn({ triggered: true }),
        user,
        body: {
          public: visible,
          agentTrigger: { event: { type: 'discord.ask', source: { type: 'discord' } } },
        },
      };
      applyDiscordAskMemoryPolicy(req);
      expect(req.user.personalization.memories).toBe(false);
      expect(user.personalization.memories).toBe(true);
    },
  );
  it.each(['agentCompletion', 'agentEventDelivery'] as const)(
    'preserves the memory opt-out for verified %s turns carrying an inherited Discord trigger',
    (field) => {
      const inherited = {
        origin: {
          agentId: 'agent',
          delivery: { event: { id: 'opaque', type: 'discord.ask', occurredAt: 1 } },
        },
      };
      const untrusted = {
        ...asTurn({ triggered: false }),
        user: { personalization: { memories: true } },
        body: { [field]: { trigger: inherited } },
      };
      applyDiscordAskMemoryPolicy(untrusted);
      expect(untrusted.user.personalization.memories).toBe(true);

      const user = { personalization: { memories: true } };
      const trusted = {
        ...asTurn({ triggered: true }),
        user,
        body: { [field]: { trigger: inherited } },
      };
      applyDiscordAskMemoryPolicy(trusted);
      expect(trusted.user.personalization.memories).toBe(false);
      expect(user.personalization.memories).toBe(true);

      const unrelated = {
        ...asTurn({ triggered: true }),
        user: { personalization: { memories: true } },
        body: {
          [field]: {
            trigger: {
              origin: {
                agentId: 'agent',
                delivery: { event: { id: 'opaque', type: 'schedule.tick', occurredAt: 1 } },
              },
            },
          },
        },
      };
      applyDiscordAskMemoryPolicy(unrelated);
      expect(unrelated.user.personalization.memories).toBe(true);
    },
  );
});
