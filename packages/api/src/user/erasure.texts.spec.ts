import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMethods,
  createModels,
  createResponseStorage,
  tenantStorage,
} from '@librechat/data-schemas';
import type { AccountErasureDeps, UserErasureDeps } from './erasure';
import type { TextBinding } from '~/protection/private/owner';
import type { TextPurpose } from '~/protection/private/keys';
import { createOwnerTextFactory } from '../agents/host/keys';
import { sharedKey } from '~/protection/private/keys.helper';
import { eraseAccountData, eraseUserData } from './erasure';

const credentials = process.env.CREDS_KEY;
let mongo: MongoMemoryReplSet;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  process.env.CREDS_KEY = sharedKey;
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60000);

afterAll(async () => {
  if (credentials === undefined) delete process.env.CREDS_KEY;
  else process.env.CREDS_KEY = credentials;
  await mongoose.disconnect();
  await mongo?.stop();
});

const binding: TextBinding = () => ['place'];

/** The real records of chats and responses; every other step succeeds and does nothing. */
function withRecords<Deps extends AccountErasureDeps | UserErasureDeps>(steps: Partial<Deps>) {
  const real: Partial<Deps> = {
    ...steps,
    deleteConvos: methods.deleteConvos,
    deleteMessages: methods.deleteMessages,
    openCheckpointDeletion: async () => ({
      conversationIds: () => [],
      remember: async () => undefined,
      cleanup: async () => undefined,
      acknowledge: async () => undefined,
    }),
  };
  return new Proxy(real as Deps, {
    get: (target, key) => Reflect.get(target, key) ?? (async () => []),
  });
}

/** A person with one sealed text of each kind. The schedule reference is held by their browser. */
async function createPerson() {
  const userId = new mongoose.Types.ObjectId().toString();
  const conversationId = `conversation-${userId}`;
  return tenantStorage.run({ userId }, async () => {
    await mongoose.models.User.create({
      _id: userId,
      email: `${userId}@example.com`,
      provider: 'local',
    });
    const seal = async (purpose: TextPurpose) => {
      const text = createOwnerTextFactory(purpose, methods)(userId);
      if (!text) throw new Error('Expected a usable key');
      return (await text.sealer())('private', binding);
    };
    const [reasoning, file, request] = [
      await seal('responses'),
      await seal('responses'),
      await seal('responses'),
    ];
    const reference = await seal('schedules');
    await mongoose.models.Conversation.collection.insertOne({ user: userId, conversationId });
    await mongoose.models.Message.collection.insertOne({
      user: userId,
      conversationId,
      messageId: `message-${userId}`,
      responseFileReplay: file,
      responseReasoning: [{ id: 'rs_1', encrypted_content: `lc_reason_1.${reasoning}` }],
    });
    const saved = await createResponseStorage(mongoose).reserve({
      userId,
      responseId: `resp_${userId}`,
      agentId: 'agent',
      sourceKeyId: 'key',
      requestKey: 'request',
      fingerprint: 'fingerprint',
      conversationId,
      parentMessageId: 'root',
      requestJSON: JSON.stringify({ model: 'agent', input: { sealedFileInput: request } }),
    });
    if (!saved.ok) throw new Error('Expected a stored response');
    return { userId, conversationId, sealed: [reasoning, file, request], reference };
  });
}

type Person = Awaited<ReturnType<typeof createPerson>>;

const count = async ({ userId }: Person) => {
  const { Message, Conversation, StoredResponse, UserTextKey } = mongoose.models;
  return {
    chats: await Conversation.collection.countDocuments({ user: userId }),
    messages: await Message.collection.countDocuments({ user: userId }),
    responses: await StoredResponse.collection.countDocuments({ userId }),
    keys: await UserTextKey.collection.countDocuments({ userId }),
  };
};

const open = async ({ userId, sealed, reference }: Person) => {
  const read = async (purpose: TextPurpose, values: string[]) => {
    const text = await createOwnerTextFactory(purpose, methods)(userId)?.unlock(values);
    return values.map((value) => text?.open(value, binding));
  };
  return [...(await read('responses', sealed)), ...(await read('schedules', [reference]))];
};

it.each([
  [
    'the person or the script',
    (userId: string) => eraseAccountData({ userId }, withRecords<AccountErasureDeps>({})),
  ],
  [
    'an administrator',
    (userId: string) => eraseUserData({ userId }, withRecords<UserErasureDeps>({})),
  ],
])('leaves no sealed text and no key of an account deleted by %s', async (_way, erase) => {
  const [person, other] = [await createPerson(), await createPerson()];
  for (const value of [...person.sealed, person.reference]) expect(value).toMatch(/^v2:/);
  await expect(open(person)).resolves.toEqual(Array(4).fill('private'));

  await tenantStorage.run({ userId: person.userId }, async () => {
    await erase(person.userId);
    /** A run that still asks for the key at that moment, or after it, leaves none behind. */
    const late = createOwnerTextFactory('responses', methods)(person.userId);
    const [deleted] = await Promise.allSettled([
      methods.deleteUserById(person.userId),
      late?.sealer(),
    ]);
    expect(deleted).toMatchObject({ status: 'fulfilled', value: { deletedCount: 1 } });
    await expect(
      createOwnerTextFactory('responses', methods)(person.userId)?.sealer(),
    ).rejects.toThrow('does not exist');
  });

  expect(await count(person)).toEqual({ chats: 0, messages: 0, responses: 0, keys: 0 });
  await expect(open(person)).rejects.toThrow('unavailable');
  expect(await count(other)).toEqual({ chats: 1, messages: 1, responses: 1, keys: 1 });
  await expect(open(other)).resolves.toEqual(Array(4).fill('private'));
});
