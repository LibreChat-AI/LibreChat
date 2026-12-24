import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IMessage } from '..';
import { createMessageMethods } from './message';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let server: InstanceType<typeof MongoMemoryServer>;
let Message: mongoose.Model<IMessage>;
let getRunAnswer: ReturnType<typeof createMessageMethods>['getRunAnswer'];
let findKeyAnswer: ReturnType<typeof createMessageMethods>['findKeyAnswer'];

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  Message = createModels(mongoose).Message as mongoose.Model<IMessage>;
  ({ getRunAnswer, findKeyAnswer } = createMessageMethods(mongoose));
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60_000);

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 12, minutes));

async function write(
  messageId: string,
  minutes: number,
  overrides: Partial<IMessage> = {},
): Promise<void> {
  await Message.create({
    messageId,
    conversationId: 'convo-1',
    user: 'owner-1',
    isCreatedByUser: false,
    text: messageId,
    createdAt: at(minutes),
    ...overrides,
  });
}

describe("a run's answer", () => {
  beforeAll(async () => {
    await write('person', 1, { isCreatedByUser: true });
    await write('first-answer', 2);
    await write('later-turn', 10);
    await write('another-owner', 3, { user: 'owner-2' });
  });

  it("is the latest message the agent wrote within the run's span, for its owner only", async () => {
    const answer = await getRunAnswer({
      user: 'owner-1',
      conversationId: 'convo-1',
      from: at(0),
      to: at(5),
    });
    expect(answer).toEqual(expect.objectContaining({ text: 'first-answer' }));
    // Only the text and content are read.
    expect(Object.keys(answer ?? {}).sort()).toEqual(['_id', 'text']);
  });

  it('is the latest the agent wrote when no span is given, and nothing for another owner', async () => {
    await expect(getRunAnswer({ user: 'owner-1', conversationId: 'convo-1' })).resolves.toEqual(
      expect.objectContaining({ text: 'later-turn' }),
    );
    await expect(getRunAnswer({ user: 'owner-3', conversationId: 'convo-1' })).resolves.toBeNull();
  });
});

describe('an answer that an API key received', () => {
  const user = 'key-owner';
  const inChat = { conversationId: 'key-chat', user };
  const received = (keyId: string) => ({ metadata: { responseReceipt: { keyId } } });

  beforeAll(async () => {
    await write('key-first', 1, { ...inChat, ...received('key-1') });
    await write('key-second', 2, { ...inChat, chatCompletionReceipt: { keyId: 'key-1' } });
    await write('other-key', 3, { ...inChat, ...received('key-2') });
    await write('web', 4, inChat);
    await write('question', 5, { ...inChat, ...received('key-1'), isCreatedByUser: true });
    await write('foreign', 6, { ...inChat, ...received('key-1'), user: 'someone-else' });
  });

  it.each([
    ['its latest in the conversation', 'key-chat', 'key-second'],
    ['the one with the message id', 'key-first', 'key-first'],
    ['a stored completion', 'key-second', 'key-second'],
  ])('is found: %s', async (_name, id, messageId) => {
    expect(await findKeyAnswer({ user, keyId: 'key-1', id })).toEqual({
      messageId,
      conversationId: 'key-chat',
    });
  });

  it.each(['other-key', 'web', 'question', 'foreign', 'convo-1', 'unknown'])(
    'is not found under %s',
    async (id) => {
      expect(await findKeyAnswer({ user, keyId: 'key-1', id })).toBeNull();
    },
  );
});
