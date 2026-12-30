import { logger } from '@librechat/data-schemas';
import { DEFAULT_PII_REDACTION_MAX_CHARACTERS } from 'librechat-data-provider';
import type { MessageMethods, IMessage } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ChatTurnFacts } from '../../agents/chat/origin';
import {
  createPrivateTextIngress,
  restorePrivateText,
  readSealedPrivateText,
  savePrivateTextMessage,
  saveTerminalUserMessage,
  stampPrivateTextMessage,
  stampPreliminaryPrivateTextMessage,
  requirePrivateTextPersistence,
  saveAbortedUserMessage,
  isPreDenialTextSubmission,
  isPrivateTextChatSubmission,
  getPreinspectedPrivateText,
  getPrivateTextAdmission,
  requirePrivateTextAdmission,
  rejectPrivateTextAdmission,
  savePrivateTextErrorTurn,
  getPrivateTextInspectionTokens,
  privateTextBinding,
} from './submission';
import {
  createModelBoundChatModelCallback,
  assertModelBoundContent,
} from '../../middleware/modelBoundContent';
import { AGENT_QUEUED_TURN_SOURCE, captureChatTurnOrigin } from '../../agents/chat/origin';
import { createMessageFilterPii } from '../../middleware/messageFilterPii';
import { createPrivateTextCipher, createUserTextCipher } from './crypto';
import { ContentFilterError } from '../../middleware/contentFilter';
import { createMemoryTextKeys } from './keys.helper';
import { createPrivateTextView } from './view';
import { createUserTextKeys } from './keys';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const key = 'ab'.repeat(32);
const original = 'Email alice@example.com';
const filters: FiltersConfig = {
  messages: {
    pii: {
      action: 'redact',
      fields: ['text'],
      starterPatterns: [],
      customPatterns: [
        { id: 'email', label: 'Email', regex: '[a-z]+@[a-z]+\\.[a-z]+', category: 'email' },
      ],
    },
  },
};
/** What the database keeps of the people here. */
const memory = createMemoryTextKeys();
const store = {
  getUserTextKey: jest.fn(memory.getUserTextKey),
  addUserTextKey: jest.fn(memory.addUserTextKey),
};
const keys = createUserTextKeys({ store, getKey: () => key });
const owner = { userId: 'owner', tenantId: 'tenant-a' };

async function submit(
  overrides: object = {},
  encryptionKey = key,
  facts?: Pick<ChatTurnFacts, 'triggered' | 'schedule'>,
) {
  const req = {
    path: '/',
    user: { id: 'owner', tenantId: 'tenant-a' },
    body: { text: original, clientRequestId: 'request-1', ...overrides },
  } as unknown as Request;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
  if (facts) captureChatTurnOrigin(req, { ...facts, body: req.body });
  const next = jest.fn();
  await createPrivateTextIngress({
    store,
    getFilters: () => filters,
    getLegacyPii: () => undefined,
    getKey: () => encryptionKey,
  })(req, res as unknown as Response, next);
  const message = stampPrivateTextMessage(req, {
    messageId: 'message-1',
    conversationId: 'conversation-1',
    isCreatedByUser: true,
    text: req.body.text,
  });
  return { req, res, next, message };
}

describe('private text submission boundary', () => {
  beforeEach(() => jest.clearAllMocks());

  it('limits early processing to interactive POSTs, excluding controls and queued work', () => {
    for (const path of [
      '/api/agents/chat',
      '/api/agents/chat/safe-ephemeral',
      '/api/agents/chat/fixed/dispatch',
    ]) {
      expect(
        isPrivateTextChatSubmission({
          method: 'POST',
          originalUrl: path,
          body: { text: original },
        } as Request),
      ).toBe(true);
    }
    for (const path of [
      '/api/agents/chat/abort',
      '/api/agents/chat/resume',
      '/api/agents/chat/queued-turns',
      '/api/agents/chat/steer',
      '/api/agents/chat/status/one',
    ]) {
      expect(
        isPrivateTextChatSubmission({
          method: 'POST',
          originalUrl: path,
          body: { text: original },
        } as Request),
      ).toBe(false);
    }
    expect(
      isPreDenialTextSubmission({
        method: 'POST',
        body: { text: original },
      } as Request),
    ).toBe(true);
    expect(
      isPrivateTextChatSubmission({
        method: 'GET',
        originalUrl: '/api/agents/chat',
        body: { text: original },
      } as Request),
    ).toBe(false);
  });

  it('preserves the exact encrypted user row on Stop and fails closed when missing', async () => {
    const saveMessage: MessageMethods['saveMessage'] = jest.fn(
      async (_ctx, message) => message as IMessage,
    );
    const hasPersistedPrivateText = jest.fn(
      async (_input: Parameters<MessageMethods['hasPersistedPrivateText']>[0]) => true,
    );
    const getPrivateMessageTexts = jest.fn(async (): Promise<never[]> => []);
    const store = {
      saveMessage,
      getPersistedPrivateTextId: async (
        input: Parameters<MessageMethods['hasPersistedPrivateText']>[0],
      ) => ((await hasPersistedPrivateText(input)) ? 'protected-row-id' : null),
      getPrivateMessageTexts,
    };
    const { message } = await submit();
    expect(
      await saveAbortedUserMessage(
        store,
        { userId: 'owner' },
        message,
        { context: 'Stop' },
        'tenant-a',
      ),
    ).toEqual({ _id: 'protected-row-id' });
    expect(hasPersistedPrivateText).toHaveBeenCalledWith({
      userId: 'owner',
      tenantId: 'tenant-a',
      conversationId: message.conversationId,
      messageId: message.messageId,
      text: message.text,
      privacyRevision: message.privacyRevision,
    });
    expect(saveMessage).not.toHaveBeenCalled();
    hasPersistedPrivateText.mockResolvedValueOnce(false);
    await expect(
      saveAbortedUserMessage(store, { userId: 'owner' }, message, { context: 'Stop' }, 'tenant-a'),
    ).rejects.toThrow('private value');
    expect(saveMessage).not.toHaveBeenCalled();
    expect(
      await saveAbortedUserMessage(
        store,
        { userId: 'owner' },
        {
          ...message,
          text: 'ordinary turn without private values',
          privacyRevision: undefined,
        },
        { context: 'ordinary Stop' },
        'tenant-a',
      ),
    ).toEqual({ _id: undefined });
    expect(saveMessage).toHaveBeenCalledTimes(1);
  });

  it('checks old revisionless protected jobs against storage instead of overwriting them', async () => {
    const { message } = await submit();
    const saveMessage = jest.fn(async () => message as IMessage);
    const getPrivateMessageTexts = jest.fn(async () => [
      {
        messageId: message.messageId!,
        text: message.text!,
        privacyRevision: message.privacyRevision!,
        privateText: 'v1:encrypted',
      },
    ]);
    const store = {
      saveMessage,
      getPersistedPrivateTextId: jest.fn(async (): Promise<string | null> => 'protected-row-id'),
      getPrivateMessageTexts,
    };
    const finalEvent = { requestMessage: { messageId: message.messageId, privacyRevision: '' } };
    const older = { ...message, privacyRevision: undefined };
    expect(
      await saveAbortedUserMessage(
        store,
        { userId: 'owner' },
        older,
        undefined,
        'tenant-a',
        finalEvent,
      ),
    ).toEqual({ _id: undefined });
    expect(saveMessage).toHaveBeenCalledWith({ userId: 'owner' }, older, { insertOnly: true });
    expect(finalEvent.requestMessage.privacyRevision).toBe(message.privacyRevision);
    store.getPersistedPrivateTextId.mockResolvedValueOnce(null);
    await expect(
      saveAbortedUserMessage(store, { userId: 'owner' }, older, undefined, 'tenant-a'),
    ).rejects.toThrow('private value');
    expect(saveMessage).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'stops a revisionless literal placeholder, existing row: %s',
    async (existing) => {
      const message = {
        messageId: 'literal-token',
        conversationId: 'conversation',
        isCreatedByUser: true,
        text: `[EMAIL_1_${'a'.repeat(32)}]`,
      };
      const saveMessage = jest.fn(async () =>
        Object.assign(message as IMessage, { _id: existing ? 'existing' : 'inserted' }),
      );
      const getPersistedPrivateTextId = jest.fn(async () => null);
      expect(
        await saveAbortedUserMessage(
          { saveMessage, getPersistedPrivateTextId },
          { userId: 'owner' },
          message,
          undefined,
        ),
      ).toEqual({ _id: existing ? 'existing' : 'inserted' });
      expect(saveMessage).toHaveBeenCalledWith({ userId: 'owner' }, message, { insertOnly: true });
      expect(getPersistedPrivateTextId).not.toHaveBeenCalled();
    },
  );

  it('stamps a protected preliminary job message before the created event', async () => {
    const { req, message } = await submit();
    const preliminary = stampPreliminaryPrivateTextMessage(req, {
      messageId: message.messageId,
      conversationId: message.conversationId,
      text: message.text,
    });
    expect(preliminary?.privacyRevision).toBe(message.privacyRevision);
    expect(JSON.stringify(preliminary)).not.toContain(original);
    expect(stampPreliminaryPrivateTextMessage(req, null)).toBeNull();
  });

  it('replaces request text before consumers and exposes no original in metadata or serialization', async () => {
    const { req, message, next } = await submit();
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body.text).toMatch(/^Email \[EMAIL_1_[a-f0-9]{32}\]$/);
    expect(message).toHaveProperty('privacyRevision');
    expect(JSON.stringify({ req, message })).not.toContain('alice@example.com');
  });

  it('skips only the verified, preinspected text in the second PII pass', async () => {
    const patterns: FiltersConfig = {
      messages: {
        pii: {
          action: 'redact',
          fields: ['text'],
          starterPatterns: [],
          customPatterns: [
            { id: 'email', label: 'Email', regex: 'alice@example\\.com', category: 'email' },
            { id: 'revision', label: 'Credential', regex: '[a-f0-9]{32}', category: 'credential' },
          ],
        },
      },
    };
    const req = {
      path: '/',
      user: { id: 'owner', tenantId: 'tenant-a' },
      body: {
        text: original,
        clientRequestId: 'hex-rule-1',
        input: undefined as string | undefined,
      },
    } as unknown as Request;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const ingressNext = jest.fn();
    await createPrivateTextIngress({
      store,
      getFilters: () => patterns,
      getLegacyPii: () => undefined,
      getKey: () => key,
    })(req, res as unknown as Response, ingressNext);
    expect(ingressNext).toHaveBeenCalledTimes(1);
    expect(req.body.text).toMatch(/\[EMAIL_1_[a-f0-9]{32}\]/);
    expect(getPreinspectedPrivateText(req)).toBe(req.body.text);

    const secondPass = createMessageFilterPii({
      getConfig: () => undefined,
      getFilters: () => patterns,
      getPreinspectedText: getPreinspectedPrivateText,
    });
    const next = jest.fn();
    await secondPass(req, res as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();

    req.body.input = original;
    await secondPass(req, res as unknown as Response, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).toHaveBeenCalledTimes(1);
    req.body.input = undefined;
    req.body.text = original;
    expect(getPreinspectedPrivateText(req)).toBeUndefined();
    await secondPass(req, res as unknown as Response, next);
    expect(res.status).toHaveBeenCalledTimes(2);
  });

  it('keeps trusted placeholders safe through every provider call, including restored history', async () => {
    const { message } = await submit();
    const patterns: FiltersConfig = {
      messages: {
        pii: {
          action: 'redact',
          fields: ['text', 'content_part', 'assembled_context'],
          starterPatterns: [],
          customPatterns: [
            { id: 'email', label: 'Email', regex: 'alice@example\\.com', category: 'email' },
            { id: 'hex', label: 'Credential', regex: '[a-f0-9]{32}', category: 'credential' },
          ],
        },
      },
    };
    const privateTextTokens = getPrivateTextInspectionTokens([message]);
    expect(privateTextTokens.size).toBe(1);
    const providerMessage = { role: 'user', content: message.text };
    const storedMessages = [{ ...message, role: 'user' }];
    const callback = createModelBoundChatModelCallback({
      filters: patterns,
      storedMessages,
      privateTextTokens,
    });
    expect(() => callback.handleChatModelStart(undefined, [[providerMessage]])).not.toThrow();
    expect(() =>
      callback.handleChatModelStart(undefined, [
        [providerMessage, { role: 'user', content: 'Follow up' }],
      ]),
    ).not.toThrow();
    const restored = createModelBoundChatModelCallback({
      filters: patterns,
      storedMessages: JSON.parse(JSON.stringify(storedMessages)) as typeof storedMessages,
      privateTextTokens: getPrivateTextInspectionTokens(
        JSON.parse(JSON.stringify(storedMessages)) as typeof storedMessages,
      ),
    });
    expect(() => restored.handleChatModelStart(undefined, [[providerMessage]])).not.toThrow();
    for (const unsafe of [
      original,
      `${message.text} ${'f'.repeat(32)}`,
      `Email [EMAIL_1_${'f'.repeat(32)}]`,
    ]) {
      expect(() =>
        callback.handleChatModelStart(undefined, [[{ role: 'user', content: unsafe }]]),
      ).toThrow();
    }
    expect(getPrivateTextInspectionTokens([{ ...message, privacyRevision: undefined }]).size).toBe(
      0,
    );
    expect(
      getPrivateTextInspectionTokens([{ ...message, privacyRevision: 'f'.repeat(32) }]).size,
    ).toBe(0);
    const untrusted = createModelBoundChatModelCallback({
      filters: patterns,
      storedMessages: [],
      privateTextTokens: new Set(),
    });
    expect(() => untrusted.handleChatModelStart(undefined, [[providerMessage]])).toThrow();
    expect(() =>
      assertModelBoundContent({
        filters: {
          ...patterns,
          agentInstructions: {
            pii: { customPatterns: [{ id: 'hex', label: 'Credential', regex: '[a-f0-9]{32}' }] },
          },
        },
        privateTextTokens,
        agents: [{ instructions: message.text }],
      }),
    ).toThrow();
  });

  it('uses stable retry revisions and distinct namespaces for different turns or originals', async () => {
    const first = (await submit()).message;
    expect((await submit()).message).toEqual(first);
    expect((await submit({ clientRequestId: 'request-2' })).message.text).not.toBe(first.text);
    expect((await submit({ text: 'Email bob@example.com' })).message.text).not.toBe(first.text);
  });

  it.each([
    { files: [{}] },
    { quotes: ['quote'] },
    { isRegenerate: true },
    { isEdited: true },
    { isContinued: true },
    { editedContent: {} },
    { recoverySteerId: 'steer' },
  ])('leaves unsupported submissions to the existing blocking inspector: %j', async (extra) => {
    const { req, next, message } = await submit(extra);
    expect(req.body.text).toBe(original);
    expect(message).not.toHaveProperty('privacyRevision');
    expect(next).toHaveBeenCalledTimes(1);
  });

  const occurrence = {
    triggered: true,
    schedule: { scheduleId: 'schedule', scheduledFor: '2026-01-01T00:00:00.000Z', manual: false },
  };
  const from = (type: string) => ({ source: { type, id: 'source' } });
  it.each([
    ['of a scheduled run', {}, occurrence],
    ['of a subscription', { agentTrigger: { event: from('subscription') } }, { triggered: true }],
    ['of a subscription, in a chat', { agentEvent: from('subscription') }, { triggered: true }],
    ['from Discord', { agentTrigger: { event: from('discord') } }, { triggered: true }],
  ])('replaces the prompt %s, the same on each attempt', async (_name, body, facts) => {
    const first = await submit(body, key, facts);
    expect(first.message.text).toMatch(/^Email \[EMAIL_1_[0-9a-f]{32}\]$/);
    expect(first.message.privacyRevision).toEqual(expect.any(String));
    expect((await submit(body, key, facts)).message).toEqual(first.message);
    const { req } = await submit({ ...body, files: [{}] }, key, facts);
    expect(req.body.text).toBe(original);
  });

  it.each([
    ['an event of no source', {}],
    ['an event of a source not named here', { agentTrigger: { event: from('new') } }],
    ['an event an API key posted', { agentTrigger: { event: from('remote_api_key') } }],
    ['work an event began', { agentEventDelivery: { event: from('subscription') } }],
    ['a queued message', { agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE } }],
  ])('leaves %s to the existing blocking inspector', async (_name, body) => {
    const { req, message } = await submit(body, key, { triggered: true });
    expect(req.body.text).toBe(original);
    expect(message).not.toHaveProperty('privacyRevision');
  });

  it('checks the entire text beyond the replacement limit', async () => {
    const text = 'x'.repeat(DEFAULT_PII_REDACTION_MAX_CHARACTERS + 1);
    const plain = await submit({ text });
    expect(plain.next).toHaveBeenCalled();
    expect(plain.message.text).toBe(text);
    expect(readSealedPrivateText(plain.req)).toBeUndefined();

    const matched = await submit({ text: text + original });
    expect(matched.res.status).toHaveBeenCalledWith(400);
    expect(matched.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'content_filter_block', rule: 'private-text' }),
    );
  });

  it('looks for a key only when a text has a match, and then once', async () => {
    await keys.ensure('owner');
    jest.clearAllMocks();
    const { req, next } = await submit({ text: 'Nothing private here' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(readSealedPrivateText(req)).toBeUndefined();
    expect(store.getUserTextKey).not.toHaveBeenCalled();
    await submit();
    expect(store.getUserTextKey).toHaveBeenCalledTimes(1);
    expect(store.addUserTextKey).not.toHaveBeenCalled();
  });

  it('goes on without a match in the same step', () => {
    const next = jest.fn();
    const pass = (rules: FiltersConfig | undefined, text: string) =>
      createPrivateTextIngress({
        store,
        getFilters: () => rules,
        getLegacyPii: () => undefined,
        getKey: () => key,
      })({ path: '/', user: owner, body: { text } } as unknown as Request, {} as Response, next);
    void pass(undefined, original);
    expect(next).toHaveBeenCalledTimes(1);
    void pass(filters, 'Nothing private here');
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('refuses a match when the key cannot be read, and logs no text', async () => {
    store.getUserTextKey.mockRejectedValueOnce(new Error(`lost ${original}`));
    const { next, res } = await submit();
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(logger.error).mock.calls)).not.toContain('alice');
  });

  it('writes the same row in the process a turn is handed to, also from a release without personal keys', async () => {
    const save: MessageMethods['saveMessage'] = jest.fn(
      async (_ctx, value, metadata) =>
        ({ ...value, privacyRevision: metadata?.privateText?.revision }) as IMessage,
    );
    const shared = createPrivateTextCipher(key);
    const { req, message } = await submit();
    const own = readSealedPrivateText(req)!;
    expect(JSON.stringify(own)).not.toContain('alice');
    const older = {
      ...owner,
      revision: own.revision,
      text: own.text,
      envelope: shared.seal(original, ['owner', 'tenant-a', own.revision]),
    };
    for (const [sealed, cipher] of [
      [own, createUserTextCipher(await keys.ensure('owner'))],
      [older, shared],
    ] as const) {
      const run = { user: { id: 'owner', tenantId: 'tenant-a' } };
      restorePrivateText(run, sealed, key);
      const saved = await savePrivateTextMessage(save, run, { userId: 'owner' }, message);
      const envelope = jest.mocked(save).mock.lastCall?.[2]?.privateText?.envelope ?? '';
      expect(cipher.open(envelope, privateTextBinding(cipher, owner, saved!))).toBe(original);
    }
  });

  it('fails closed without a valid key and does not echo matched text', async () => {
    const { next, res } = await submit({}, '');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain(original);
  });

  it('commits canonical text and ciphertext together and binds the owner view to final identity', async () => {
    const { req, message } = await submit();
    let envelope = '';
    const save: MessageMethods['saveMessage'] = jest.fn(async (_ctx, value, metadata) => {
      envelope = metadata?.privateText?.envelope ?? '';
      expect(JSON.stringify({ value, metadata })).not.toContain(original);
      return { ...value, privacyRevision: metadata?.privateText?.revision } as IMessage;
    });
    const saved = await savePrivateTextMessage(save, req, { userId: 'owner' }, message);
    expect(save).toHaveBeenCalledTimes(1);
    const cipher = createUserTextCipher(await keys.ensure('owner'));
    const binding = privateTextBinding(cipher, owner, saved!);
    expect(binding).toEqual(['conversation-1', 'message-1', message.privacyRevision, message.text]);
    expect(cipher.open(envelope, binding)).toBe(original);
    for (let index = 0; index < binding.length; index++) {
      const tampered = [...binding];
      tampered[index] += '-changed';
      expect(() => cipher.open(envelope, tampered)).toThrow('Private message text is unavailable.');
    }
    const other = createUserTextCipher(await keys.ensure('somebody-else'));
    expect(() => other.open(envelope, binding)).toThrow();
    expect(() => createPrivateTextCipher(key).open(envelope, binding)).toThrow();
    expect(() => cipher.open(envelope.slice(0, -4) + 'abcd', binding)).toThrow();
    await expect(savePrivateTextMessage(save, req, { userId: 'other' }, message)).rejects.toThrow();
    await expect(
      savePrivateTextMessage(save, req, { userId: 'owner' }, { ...message, tenantId: 'tenant-b' }),
    ).rejects.toThrow();
    await expect(
      savePrivateTextMessage(save, req, { userId: 'owner' }, { ...message, text: original }),
    ).rejects.toThrow();
    await expect(savePrivateTextMessage(save, {}, { userId: 'owner' }, message)).rejects.toThrow();
    expect(() => stampPrivateTextMessage(req, { ...message, text: original })).toThrow();
    expect(save).toHaveBeenCalledTimes(1);
    await expect(savePrivateTextMessage(save, req, { userId: 'owner' }, message)).resolves.toEqual(
      saved,
    );
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('verifies an edited reply’s protected parent without rewriting it', async () => {
    const { message } = await submit();
    const req = { user: { id: 'owner', tenantId: 'tenant-a' } };
    const store = { saveMessage: jest.fn(), getPersistedPrivateTextId: jest.fn() };
    store.getPersistedPrivateTextId.mockResolvedValueOnce(null).mockResolvedValueOnce('stored-id');
    const ctx = { userId: 'owner' };
    await expect(saveTerminalUserMessage(store, req, false, ctx, message)).rejects.toThrow();
    await expect(
      saveTerminalUserMessage(store, req, true, ctx, { ...message, tenantId: 'tenant-b' }),
    ).rejects.toThrow();
    expect(store.getPersistedPrivateTextId).not.toHaveBeenCalled();
    await expect(saveTerminalUserMessage(store, req, true, ctx, message)).rejects.toThrow();
    await expect(saveTerminalUserMessage(store, req, true, ctx, message)).resolves.toEqual({
      _id: 'stored-id',
    });
    expect(store.getPersistedPrivateTextId).toHaveBeenLastCalledWith({
      userId: 'owner',
      tenantId: 'tenant-a',
      messageId: message.messageId,
      conversationId: message.conversationId,
      text: message.text,
      privacyRevision: message.privacyRevision,
    });
    expect(store.saveMessage).not.toHaveBeenCalled();
  });

  it('does not release main provider admission until persistence finishes', async () => {
    const { req, message } = await submit();
    let finish!: (result: { message: typeof message }) => void;
    const pending = new Promise<{ message: typeof message }>((resolve) => {
      finish = resolve;
    });
    const provider = jest.fn();
    const started = requirePrivateTextPersistence(req, () => pending).then(provider);
    await Promise.resolve();
    expect(provider).not.toHaveBeenCalled();
    finish({ message });
    await started;
    expect(provider).toHaveBeenCalledTimes(1);
    await expect(requirePrivateTextPersistence(req, async () => ({}))).rejects.toThrow();
    await expect(
      requirePrivateTextPersistence(req, async () => {
        throw new Error('write failed');
      }),
    ).rejects.toThrow();
  });

  it('requires a persistence gate for a captured turn before allowing any model callback', async () => {
    const { req } = await submit();
    expect(() => getPrivateTextAdmission(req, undefined)).toThrow(
      expect.objectContaining({ code: 'content_filter_block' }),
    );
    expect(getPrivateTextAdmission(undefined, undefined)).toBeUndefined();
    expect(getPrivateTextAdmission({}, undefined)).toBeUndefined();
  });

  it.each(['failure', 'rejection', 'abort'])(
    'suppresses side effects on protected %s',
    async (outcome) => {
      const { req, message } = await submit();
      const abortController = new AbortController();
      const sideEffect = jest.fn();
      const pending = requirePrivateTextAdmission(req, abortController.signal).then(sideEffect);
      await Promise.resolve();
      expect(sideEffect).not.toHaveBeenCalled();
      if (outcome === 'abort') {
        abortController.abort();
      } else {
        rejectPrivateTextAdmission(req);
      }
      await expect(pending).rejects.toThrow();
      expect(sideEffect).not.toHaveBeenCalled();
      expect(message.text).not.toContain(original);
    },
  );

  it('holds optional side effects until the admitted atomic write finishes', async () => {
    const { req, message } = await submit();
    const sideEffect = jest.fn();
    const waiting = requirePrivateTextAdmission(req).then(sideEffect);
    let finish!: (result: { message: typeof message }) => void;
    const write = new Promise<{ message: typeof message }>((resolve) => {
      finish = resolve;
    });
    const admitted = getPrivateTextAdmission(req, () => write)!();
    await Promise.resolve();
    expect(sideEffect).not.toHaveBeenCalled();
    finish({ message });
    await admitted;
    await waiting;
    expect(sideEffect).toHaveBeenCalledTimes(1);
  });

  function policyError() {
    return new ContentFilterError({
      detectorId: 'pii-pattern',
      ruleId: 'secret',
      label: 'secret',
      source: 'message',
      field: 'text',
      provenance: 'user',
      fragmentId: 'history',
      fragmentPath: '/text',
    });
  }

  it('rejects terminal recovery before any write when protected content admission failed', async () => {
    const { req, message } = await submit();
    const saveErrorTurn = jest.fn(async () => {});
    await savePrivateTextErrorTurn(req, policyError(), saveErrorTurn);
    expect(saveErrorTurn).not.toHaveBeenCalled();
    const save = jest.fn(async () => message as IMessage);
    await expect(savePrivateTextMessage(save, req, { userId: 'owner' }, message)).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    const start = jest.fn(async () => ({ message }));
    await expect(requirePrivateTextPersistence(req, start)).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
  });

  it('cannot revive failed persistence through terminal recovery or a later admission', async () => {
    const { req, message } = await submit();
    await expect(requirePrivateTextPersistence(req, async () => ({}))).rejects.toThrow();
    const recovery = jest.fn(async () => {});
    await savePrivateTextErrorTurn(req, new Error('persistence failure'), recovery);
    expect(recovery).not.toHaveBeenCalled();
    await expect(requirePrivateTextPersistence(req, async () => ({ message }))).rejects.toThrow();
  });

  it('does not announce a write that resolves after an admission rejection', async () => {
    const { req, message } = await submit();
    let finish!: (result: { message: typeof message }) => void;
    const write = new Promise<{ message: typeof message }>((resolve) => {
      finish = resolve;
    });
    const announce = jest.fn();
    const admission = requirePrivateTextPersistence(req, () => write, announce);
    rejectPrivateTextAdmission(req);
    finish({ message });
    await expect(admission).rejects.toThrow();
    expect(announce).not.toHaveBeenCalled();
  });

  it('retains ordinary error recovery and already-admitted protected turns', async () => {
    const ordinary = jest.fn(async () => {});
    await savePrivateTextErrorTurn({}, policyError(), ordinary);
    expect(ordinary).toHaveBeenCalledTimes(1);
    const { req, message } = await submit();
    await requirePrivateTextPersistence(req, async () => ({ message }));
    rejectPrivateTextAdmission(req); // Terminal cleanup cannot undo a committed admission.
    const recovery = jest.fn(async () => {});
    await savePrivateTextErrorTurn(req, policyError(), recovery);
    expect(recovery).toHaveBeenCalledTimes(1);
    await expect(requirePrivateTextAdmission(req)).resolves.toBeUndefined();
  });

  it('rejects stale or swallowed persistence results, including a duplicate ID with different text', async () => {
    const { req, message } = await submit();
    const save: MessageMethods['saveMessage'] = jest.fn(async () => undefined);
    await expect(savePrivateTextMessage(save, req, { userId: 'owner' }, message)).rejects.toThrow();
    await expect(
      requirePrivateTextPersistence(req, async () => ({ message: { ...message, text: 'stale' } })),
    ).rejects.toThrow();
  });

  it('returns original text only from the authenticated private view, with no-store headers', async () => {
    const { req, message } = await submit();
    const cipher = createPrivateTextCipher(key);
    const row = {
      ...message,
      privacyRevision: message.privacyRevision!,
      privateText: cipher.seal(original, privateTextBinding(cipher, owner, message)),
    };
    const read = jest.fn(async () => [row]);
    const handler = createPrivateTextView({ store, read, getKey: () => key });
    req.params = { conversationId: 'conversation-1' };
    req.body = { messageIds: ['message-1'] };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
    await handler(req, res as unknown as Response, jest.fn());
    expect(read).toHaveBeenCalledWith({
      userId: 'owner',
      tenantId: 'tenant-a',
      conversationId: 'conversation-1',
      messageIds: ['message-1'],
    });
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(res.json).toHaveBeenCalledWith({
      messages: [
        {
          messageId: 'message-1',
          revision: row.privacyRevision,
          canonicalText: row.text,
          text: original,
        },
      ],
    });
    req.body.messageIds = Array(51).fill('message-1');
    await handler(req, res as unknown as Response, jest.fn());
    expect(res.status).toHaveBeenLastCalledWith(400);
    expect(read).toHaveBeenCalledTimes(1);
    await handler(
      { params: req.params, body: { messageIds: ['message-1'] } } as Request,
      res as unknown as Response,
      jest.fn(),
    );
    expect(res.status).toHaveBeenLastCalledWith(401);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('shows originals under the personal key beside older ones, with one read of the key', async () => {
    const { req, message } = await submit();
    const shared = createPrivateTextCipher(key);
    const own = createUserTextCipher(await keys.ensure('owner'));
    const rows = [shared, own, own].map((cipher, index) => {
      const row = {
        ...message,
        messageId: `m-${index}`,
        privacyRevision: message.privacyRevision!,
      };
      return {
        ...row,
        privateText: cipher.seal(original, privateTextBinding(cipher, owner, row)),
      };
    });
    const read = jest.fn(async () => rows);
    const show = createPrivateTextView({ store, read, getKey: () => key });
    const view = async () => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
      await show(req, res as unknown as Response, jest.fn());
      const [{ messages = [] }] = res.json.mock.lastCall;
      return [
        res.status.mock.lastCall[0],
        messages.map(({ text }: { text?: string }) => text ?? null),
      ];
    };
    req.params = { conversationId: 'conversation-1' };
    req.body = { messageIds: ['m-0', 'm-1', 'm-2'] };

    store.getUserTextKey.mockClear();
    expect(await view()).toEqual([200, [original, original, original]]);
    expect(store.getUserTextKey).toHaveBeenCalledTimes(1);

    store.getUserTextKey.mockResolvedValueOnce(null);
    expect(await view()).toEqual([200, [original, null, null]]);

    store.getUserTextKey.mockRejectedValueOnce(new Error('no primary'));
    expect(await view()).toEqual([503, []]);

    store.getUserTextKey.mockClear();
    read.mockResolvedValueOnce(rows.slice(0, 1));
    expect(await view()).toEqual([200, [original]]);
    expect(store.getUserTextKey).not.toHaveBeenCalled();
  });

  it('returns no original when a stored row has changed canonical text or the key is unavailable', async () => {
    const { message, req } = await submit();
    const cipher = createPrivateTextCipher(key);
    const privateText = cipher.seal(original, privateTextBinding(cipher, owner, message));
    const read = jest.fn(async () => [
      {
        ...message,
        text: 'edited canonical',
        privacyRevision: message.privacyRevision!,
        privateText,
      },
    ]);
    req.params = { conversationId: 'conversation-1' };
    req.body = { messageIds: ['message-1'] };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
    await createPrivateTextView({ store, read, getKey: () => key })(
      req,
      res as unknown as Response,
      jest.fn(),
    );
    expect(JSON.stringify(res.json.mock.calls)).not.toContain(original);
    expect(res.status).toHaveBeenLastCalledWith(200);
    await createPrivateTextView({ store, read, getKey: () => '' })(
      req,
      res as unknown as Response,
      jest.fn(),
    );
    expect(res.status).toHaveBeenLastCalledWith(503);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain(original);
  });
});
