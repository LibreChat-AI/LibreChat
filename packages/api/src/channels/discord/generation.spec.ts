import { randomUUID } from 'node:crypto';
import type { AdmittedInteraction } from './commands';
import { createDiscordAskGeneration } from './generation';
import copy from './locales/en.json';

describe.each([false, true])('Discord answer visibility public=%s', (visible) => {
  const conversationId = randomUUID();
  const url = 'https://chat.test/c/' + conversationId;
  const receipt = {
    conversationId,
    agentId: 'agent',
    streamId: 'stream',
    generationCreatedAt: 20,
    responseMessageId: 'reply',
  };
  const message = jest.fn();
  const job = jest.fn();
  const stop = jest.fn();
  const resume = jest.fn();
  const generation = createDiscordAskGeneration({
    dispatch: jest.fn(),
    job,
    resume,
    message,
    stop,
  });
  beforeEach(() => {
    jest.resetAllMocks();
    job.mockResolvedValue({ status: 'complete', createdAt: 20, metadata: { userId: 'owner' } });
  });
  it('immediately hands off a generation-fenced pending MCP sign-in', async () => {
    job.mockResolvedValue({ status: 'running', createdAt: 20, metadata: { userId: 'owner' } });
    resume.mockResolvedValue({
      pendingOAuthPrompts: [{ authURL: 'private', serverName: 'hidden' }],
    });
    expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
      input: { content: 'Respond in LibreChat: <' + url + '>' },
      responseMessageId: receipt.responseMessageId,
    });
    expect(resume).toHaveBeenCalledWith('stream', 20);
  });
  it.each([
    ['text only', [{ type: 'text', text: 'final' }], 'final'],
    [
      'artifact only',
      [{ type: 'image_url', image_url: 'https://storage.invalid/private' }],
      'View file or image in LibreChat: <' + url + '>',
    ],
    [
      'mixed',
      [
        { type: 'think', think: 'secret' },
        { type: 'text', text: 'tool preamble' },
        { type: 'tool_call', arguments: 'secret' },
        { type: 'image_file', file: 'private' },
        { type: 'text', text: 'final' },
      ],
      'final\n\nView file or image in LibreChat: <' + url + '>',
    ],
  ])('projects %s', async (_name, content, expected) => {
    message.mockResolvedValue({ conversationId, content, isCreatedByUser: false });
    expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
      content: expected,
    });
    expect(message).toHaveBeenCalledWith({ user: 'owner', messageId: 'reply' });
  });
  it('links a generated file persisted only in attachments instead of dropping it', async () => {
    message.mockResolvedValue({
      conversationId,
      isCreatedByUser: false,
      content: [{ type: 'text', text: 'The report is ready.' }],
      attachments: [
        { type: 'web_search', web_search: { organic: [] } },
        { file_id: 'report', filepath: '/files/owner/report.csv', type: 'text/csv' },
      ],
    });
    expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
      content: 'The report is ready.\n\nView file or image in LibreChat: <' + url + '>',
    });
  });
  it('says nothing about a picture that the agent only looked at', async () => {
    message.mockResolvedValue({
      conversationId,
      isCreatedByUser: false,
      content: [{ type: 'text', text: 'Fixed.' }],
      attachments: [
        { file_id: 'shot', filepath: '/images/owner/shot.png', type: 'image/png', viewed: true },
      ],
    });
    expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
      content: 'Fixed.',
    });
  });
  it.each(['tool_approval', 'ask_user_question'])(
    'hands off %s without disclosure',
    async (type) => {
      job.mockResolvedValue({
        status: 'requires_action',
        createdAt: 20,
        metadata: { userId: 'owner', pendingAction: { type } },
      });
      expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
        input: { content: 'Respond in LibreChat: <' + url + '>' },
        responseMessageId: receipt.responseMessageId,
      });
      expect(message).not.toHaveBeenCalled();
    },
  );
  it.each(['', 'private draft'])(
    'reports a saved stop after job cleanup (text %j)',
    async (text) => {
      job.mockResolvedValue(undefined);
      const draft = {
        conversationId,
        isCreatedByUser: false,
        unfinished: true,
        error: false,
        text,
      };
      message.mockResolvedValue(draft);
      expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toBeNull();

      message.mockResolvedValue({ ...draft, metadata: { stopped: true } });
      expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
        content: copy.stoppedAnswer,
      });
    },
  );
  it('lets the same conversation finish after cutoff', async () => {
    job.mockResolvedValueOnce({ status: 'running', createdAt: 20, metadata: { userId: 'owner' } });
    expect(await generation.answer(receipt, 'owner', 'https://chat.test', true)).toEqual({
      content: 'Open the conversation in LibreChat: <' + url + '>',
    });
    message.mockResolvedValue({
      conversationId,
      content: [{ type: 'text', text: 'Complete answer' }],
      isCreatedByUser: false,
    });
    expect(await generation.answer(receipt, 'owner', 'https://chat.test', false)).toEqual({
      content: 'Complete answer',
    });
    expect(stop).not.toHaveBeenCalled();
  });
  it('reuses the exact conversation on a signed replay and keeps a second prompt independent', async () => {
    const dispatch = jest.fn(async (envelope) => ({
      mode: 'fire' as const,
      status: 'started' as const,
      conversationId: envelope.run.conversationId,
      responseMessageId: 'reply',
    }));
    const host = createDiscordAskGeneration({ dispatch, job, message, stop, resume });
    const event: AdmittedInteraction = {
      applicationId: '123',
      eventId: '456',
      actorId: '8',
      channelId: '7',
      guildId: '9',
      token: 'mock',
      command: 'ask',
      ask: { prompt: 'first', public: visible },
      applicationRevision: randomUUID(),
      installationId: randomUUID(),
      installationRevision: randomUUID(),
      bindingRevision: randomUUID(),
      registrationGeneration: randomUUID(),
      sender: { userId: 'owner', revision: randomUUID() },
    };
    const key = Buffer.alloc(32, 1);
    const first = await host.start(event, 'agent', key);
    expect(await host.start(event, 'agent', key)).toEqual(first);
    const next = await host.start(
      { ...event, eventId: '457', ask: { prompt: 'second', public: visible } },
      'agent',
      key,
    );
    expect(next.conversationId).not.toBe(first.conversationId);
    expect(dispatch.mock.calls[2][0].input).toEqual('second');
  });
  it('treats a replaced replay as not deliverable and hands off the conversation link', async () => {
    const dispatch = jest.fn(async (envelope) => ({
      mode: 'fire' as const,
      status: 'replaced' as const,
      conversationId: envelope.run.conversationId,
      streamId: envelope.run.conversationId,
      generationCreatedAt: 99,
      responseMessageId: 'later-web-reply',
    }));
    const host = createDiscordAskGeneration({ dispatch, job, message, stop, resume });
    const event: AdmittedInteraction = {
      applicationId: '123',
      eventId: '456',
      actorId: '8',
      channelId: '7',
      guildId: '9',
      token: 'mock',
      command: 'ask',
      ask: { prompt: 'first', public: visible },
      applicationRevision: randomUUID(),
      installationId: randomUUID(),
      installationRevision: randomUUID(),
      bindingRevision: randomUUID(),
      registrationGeneration: randomUUID(),
      sender: { userId: 'owner', revision: randomUUID() },
    };
    const saved = await host.start(event, 'agent', Buffer.alloc(32, 1));
    expect(saved).toEqual({
      conversationId: saved.conversationId,
      agentId: 'agent',
      replaced: true,
    });
    expect(saved.streamId).toBeUndefined();
    expect(saved.generationCreatedAt).toBeUndefined();
    expect(saved.responseMessageId).toBeUndefined();
    const expectedUrl = 'https://chat.test/c/' + saved.conversationId;
    expect(await host.answer(saved, 'owner', 'https://chat.test', false)).toEqual({
      content: 'Open the conversation in LibreChat: <' + expectedUrl + '>',
    });
    await host.stop(saved, 'owner');
    expect(job).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(message).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("answers a settled replay from the turn's own response, or links when none is stored", async () => {
    const job = jest.fn();
    const resume = jest.fn();
    const message = jest.fn();
    const messages = jest.fn().mockResolvedValue([]);
    const stop = jest.fn();
    const dispatch = jest.fn(async (envelope) => ({
      mode: 'fire' as const,
      status: 'settled' as const,
      conversationId: envelope.run.conversationId!,
      generationCreatedAt: 77,
    }));
    const host = createDiscordAskGeneration({ dispatch, job, message, messages, stop, resume });
    const event: AdmittedInteraction = {
      applicationId: '123',
      eventId: '456',
      actorId: '8',
      channelId: '7',
      guildId: '9',
      token: 'mock',
      command: 'ask',
      ask: { prompt: 'first', public: false },
      applicationRevision: randomUUID(),
      installationId: randomUUID(),
      installationRevision: randomUUID(),
      bindingRevision: randomUUID(),
      registrationGeneration: randomUUID(),
      sender: { userId: 'owner', revision: randomUUID() },
    };
    const saved = await host.start(event, 'agent', Buffer.alloc(32, 1));
    expect(saved).toEqual({
      conversationId: saved.conversationId,
      agentId: 'agent',
      settled: true,
    });
    expect(saved.streamId).toBeUndefined();
    expect(saved.generationCreatedAt).toBeUndefined();
    expect(saved.responseMessageId).toBeUndefined();
    const expectedUrl = 'https://chat.test/c/' + saved.conversationId;
    expect(await host.answer(saved, 'owner', 'https://chat.test', false)).toEqual({
      content: 'Open the conversation in LibreChat: <' + expectedUrl + '>',
    });
    messages.mockResolvedValue([
      {
        conversationId: saved.conversationId,
        isCreatedByUser: false,
        content: [{ type: 'text', text: 'final' }],
      },
    ]);
    expect(await host.answer(saved, 'owner', 'https://chat.test', false)).toEqual({
      content: 'final',
    });
    expect(messages).toHaveBeenCalledWith(
      { user: 'owner', conversationId: saved.conversationId, isCreatedByUser: false },
      undefined,
      { sort: { createdAt: 1 }, limit: 1 },
    );
    await host.stop(saved, 'owner');
    expect(job).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(message).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});
