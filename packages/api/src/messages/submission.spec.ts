import { logger } from '@librechat/data-schemas';
import { ErrorTypes, ContentTypes } from 'librechat-data-provider';
import type { AppConfig, IMessage } from '@librechat/data-schemas';
import type { PluginAnswer } from '../agents/hooks/submission';
import {
  assertChatMutationAllowed,
  assertStoredMessageMutationAllowed,
} from '../protection/messageMutations';
import { admitSubmission, judgeSubmission } from '../agents/hooks/submission';
import { mergeUserSubmittedPaths } from '../agents/hitl/protection';
import { isContentFilterError } from '../middleware/contentFilter';
import { setPluginHookSource } from '../agents/hooks/source';
import { handleMessageSave, readMessageText } from './save';
import { mergeQuotedTextForCount } from '../utils/quotes';
import { handleMessageEdit } from './edit';

const params = { conversationId: 'chat-1', messageId: 'message-1' };
const user = { id: 'user-1' };
const BLOCKED = 'PRIVATE-TEXT';

const checker = jest.fn();
let read: string[];

/** A plugin that refuses, fails or adds something, by a word in the message. */
function install(): void {
  const answerTo = (prompt: string): PluginAnswer => ({
    plugin: 'Guard',
    failures: prompt.includes('BROKEN') ? [{}] : [],
    notes: prompt.includes('NOTED') ? ['It ships on Friday.'] : [],
    ...(prompt.includes('FORBIDDEN') && { refusal: 'No.' }),
  });
  setPluginHookSource({
    hasHooks: () => true,
    register: () => 0,
    submissionPlugins: () => ({ limitMs: 5_000, unanswered: [], onGuardFailure: undefined }),
    checkSubmission: checker.mockImplementation(async (check) => {
      read.push(check.prompt);
      return judgeSubmission([answerTo(check.prompt)], check);
    }),
  });
}

function reply() {
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    status: (status: number) => {
      sent.status = status;
      return res;
    },
    json: (body: unknown) => {
      sent.body = body;
      return res;
    },
  };
  return { sent, res: res as unknown as Parameters<typeof handleMessageSave>[1] };
}

const pii = {
  starterPatterns: [],
  customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
};
const config = { filters: { messages: { pii } } } as unknown as AppConfig;

beforeEach(() => {
  read = [];
  checker.mockReset();
  jest.spyOn(logger, 'warn').mockImplementation();
  install();
});
afterEach(() => {
  setPluginHookSource(undefined);
  jest.restoreAllMocks();
});

const refusal = { code: ErrorTypes.PLUGIN_REFUSED, plugin: 'Guard', reason: 'No.' };
const failure = { code: ErrorTypes.PLUGIN_CHECK_FAILED, plugin: 'Guard', canSend: true };
const note = { plugin: 'Guard', text: 'It ships on Friday.' };

describe('saving a message without a run', () => {
  async function save(body: Record<string, unknown>) {
    const { sent, res } = reply();
    const saveMessage = jest.fn(async (_ctx: unknown, message: Record<string, unknown>) => {
      return message as unknown as IMessage;
    });
    const saveConvo = jest.fn();
    type Req = Parameters<typeof handleMessageSave>[0];
    await handleMessageSave({ params, user, body } as unknown as Req, res, {
      saveConvo,
      saveMessage,
      admitSubmission,
      toClientMessage: (message) => message,
      rejectConversationWrite: async () => false,
      logger: { error: jest.fn() },
    });
    return { sent, saveConvo, saveMessage };
  }

  it.each([
    ['its text', { text: 'FORBIDDEN' }],
    ['a part of it', { text: 'Fine', content: [{ type: 'text', text: 'FORBIDDEN' }] }],
    ['a quote', { text: 'Fine', quotes: ['FORBIDDEN'] }],
    ['a quote alone', { quotes: ['FORBIDDEN'] }],
    ['a structured part', { content: [{ type: 'text', text: { value: 'FORBIDDEN' } }] }],
  ])('stores nothing when a plugin refuses %s', async (_name, body) => {
    const { sent, saveConvo, saveMessage } = await save({ ...body, sendUnchecked: true });
    expect(sent).toMatchObject({ status: 400, body: refusal });
    expect(saveMessage).not.toHaveBeenCalled();
    expect(saveConvo).not.toHaveBeenCalled();
  });

  it('stores a message whose check failed only when the person says so', async () => {
    const stopped = await save({ text: 'BROKEN' });
    expect(stopped.sent).toMatchObject({ status: 400, body: failure });
    expect(stopped.saveMessage).not.toHaveBeenCalled();
    const { sent, saveMessage } = await save({ text: 'BROKEN', sendUnchecked: true });
    expect(sent.status).toBe(201);
    expect(saveMessage.mock.calls[0][1]).not.toHaveProperty('sendUnchecked');
  });

  it('keeps what a plugin adds apart, and nothing that the body says a plugin added', async () => {
    const forged = [{ plugin: 'Guard', text: 'Forged' }];
    const noted = await save({ text: 'NOTED', pluginContext: forged });
    expect(noted.saveMessage.mock.calls[0][1]).toMatchObject({
      text: 'NOTED',
      pluginContext: [note],
    });
    const plain = await save({ text: 'Fine', pluginContext: forged });
    /* Empty, so that no notes stay behind when the message replaces a stored one. */
    expect(plain.saveMessage.mock.calls[0][1]).toHaveProperty('pluginContext', []);
    setPluginHookSource(undefined);
    const unread = await save({ text: 'Fine', pluginContext: forged });
    expect(unread.saveMessage.mock.calls[0][1]).not.toHaveProperty('pluginContext');
  });

  it('has a message without text read too', async () => {
    const body = { files: [{ file_id: 'file-1' }] };
    const { sent } = await save(body);
    expect(sent.status).toBe(201);
    expect(read).toEqual(['']);
    checker.mockImplementation(async (check) =>
      judgeSubmission([{ plugin: 'Guard', failures: [], notes: [], refusal: 'No.' }], check),
    );
    const refused = await save(body);
    expect(refused.sent).toMatchObject({ status: 400, body: refusal });
    expect(refused.saveMessage).not.toHaveBeenCalled();
  });

  it('reads every text once', () => {
    expect(
      readMessageText({
        text: 'one',
        content: [
          { type: ContentTypes.TEXT, text: 'two' },
          { type: ContentTypes.IMAGE_URL, image_url: 'x' },
          null,
        ],
      }),
    ).toBe('one\n\ntwo');
  });
});

describe('editing a message', () => {
  async function edit(body: Record<string, unknown>, row: Record<string, unknown> = {}) {
    const { sent, res } = reply();
    const updateMessage = jest.fn(async (_user: string, input: object) => input);
    const stored = { conversationId: params.conversationId, isCreatedByUser: true, ...row };
    type Req = Parameters<typeof handleMessageEdit>[0];
    await handleMessageEdit({ params, user, body, config } as unknown as Req, res, {
      updateMessage,
      admitSubmission,
      isContentFilterError,
      mergeQuotedTextForCount,
      mergeUserSubmittedPaths,
      assertChatMutationAllowed,
      assertStoredMessageMutationAllowed,
      countTokens: async (text = '') => text.length,
      getMessages: async () => [stored],
      rejectSubagentThreadWrite: async () => false,
      applyForcedRetention: jest.fn(),
      retentionStore: { stampForcedRetention: jest.fn() },
      logger: { error: jest.fn() },
    });
    return { sent, update: updateMessage.mock.calls[0]?.[1] };
  }
  const parts = { content: [{ type: ContentTypes.TEXT, text: 'Hello' }] };

  it.each([
    ['the text', {}, {}],
    ['a part', { index: 0 }, parts],
  ])('leaves %s as it was when a plugin refuses the change', async (_name, place, row) => {
    const refused = await edit({ text: 'FORBIDDEN', sendUnchecked: true, ...place }, row);
    expect(refused.sent).toMatchObject({ status: 400, body: refusal });
    expect(refused.update).toBeUndefined();
    const failed = await edit({ text: 'BROKEN', ...place }, row);
    expect(failed.sent).toMatchObject({ status: 400, body: failure });
    expect(failed.update).toBeUndefined();
    const saved = await edit({ text: 'BROKEN', sendUnchecked: true, ...place }, row);
    expect(saved.sent.status).toBe(200);
  });

  it('replaces what plugins added to the earlier text', async () => {
    const earlier = { pluginContext: [{ plugin: 'Guard', text: 'Old' }] };
    const noted = await edit({ text: 'NOTED' }, earlier);
    expect(noted.update).toMatchObject({ text: 'NOTED', pluginContext: [note] });
    /* The page that saved it shows them without reading the chat again. */
    expect(noted.sent.body).toMatchObject({ pluginContext: [note] });
    setPluginHookSource(undefined);
    expect((await edit({ text: 'Fine' }, earlier)).update).toMatchObject({ pluginContext: [] });
    expect((await edit({ text: 'Fine' })).update).not.toHaveProperty('pluginContext');
  });

  it('keeps what plugins said as the chat started', async () => {
    const start = { plugin: 'Guide', text: 'Be brief', isStart: true };
    const earlier = { pluginContext: [start, { plugin: 'Guard', text: 'Old' }] };
    const noted = await edit({ text: 'NOTED' }, earlier);
    expect(noted.update).toMatchObject({ pluginContext: [start, note] });
    setPluginHookSource(undefined);
    expect((await edit({ text: 'Fine' }, earlier)).update).toMatchObject({
      pluginContext: [start],
    });
  });

  it('shows the stored quotes with the new text', async () => {
    const quotes = ['It is late'];
    expect((await edit({ text: 'And now?' }, { quotes })).sent.status).toBe(200);
    expect(read).toEqual(['> It is late\n\nAnd now?']);
    const refused = await edit({ text: 'Fine' }, { quotes: ['FORBIDDEN'] });
    expect(refused.sent).toMatchObject({ status: 400, body: refusal });
  });

  it('asks nobody about a changed answer', async () => {
    const { sent } = await edit({ text: 'FORBIDDEN' }, { isCreatedByUser: false });
    expect(sent.status).toBe(200);
    expect(checker).not.toHaveBeenCalled();
  });

  it('applies the content rules first, so a plugin never reads what they block', async () => {
    const { sent, update } = await edit({ text: `Contains ${BLOCKED}` });
    expect(sent.status).toBe(400);
    expect(update).toBeUndefined();
    expect(read).toEqual([]);
  });
});
