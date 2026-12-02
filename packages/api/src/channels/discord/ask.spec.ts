import { discordAskAnswer, discordAskTurn, parseDiscordAskOptions } from './ask';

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
  it('escapes mentions and keeps a short answer in the original response', () => {
    expect(discordAskAnswer('Hello @everyone', continuation, false)).toEqual({
      content: 'Hello @\u200beveryone',
    });
  });
  it('splits a long answer into a bounded preview and a complete attachment including at the cutoff', () => {
    const answer = '🌘'.repeat(2500);
    const result = discordAskAnswer(answer, continuation, true);
    expect(result.attachment).toBe(answer);
    expect(result.content.length).toBeLessThanOrEqual(2000);
    expect(result.content).toContain(continuation.href);
    expect(result.content).not.toContain('�');
  });
});
