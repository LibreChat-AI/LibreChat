import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IConversation } from '~/types';
import { createMethods } from '~/methods';
import { createModels } from '~/models';

/** The most that Amazon DocumentDB documents for one entry of an index. */
const MAX_KEY_BYTES = 2048;
const userId = new mongoose.Types.ObjectId().toString();
const LONG = { Chinese: '标'.repeat(1024), emoji: '👩‍🚀'.repeat(400), Latin: 'x'.repeat(5000) };

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const read = (conversationId: string) =>
  mongoose.models.Conversation.findOne({ conversationId }).lean<IConversation>().orFail();

/** Every index of the chats that holds the title, with the size of this chat's entry. */
function sizeOfEntries(chat: IConversation): number[] {
  return mongoose.models.Conversation.schema
    .indexes()
    .filter(([keys]) => 'title' in keys)
    .map(
      ([keys]) =>
        mongoose.mongo.BSON.serialize(
          Object.fromEntries(
            Object.keys(keys).map((key) => [key, chat[key as keyof IConversation]]),
          ),
        ).length,
    );
}

describe.each(Object.entries(LONG))('a chat title that is too long (%s)', (_name, title) => {
  /** The beginning of the title, whole characters only, and small enough for every index. */
  const measure = (chat: IConversation) => {
    const stored = chat.title ?? '';
    const sizes = sizeOfEntries(chat);
    return {
      isBeginning: title.startsWith(stored) && stored.length > 600,
      isWhole: Buffer.from(stored).toString() === stored,
      fits: sizes.length > 0 && Math.max(...sizes) < MAX_KEY_BYTES,
    };
  };
  const cut = { isBeginning: true, isWhole: true, fits: true };

  it('is cut when a chat is renamed, and the answer shows the cut title', async () => {
    const conversationId = new mongoose.Types.ObjectId().toString();
    await methods.saveConvo({ userId }, { conversationId, title: 'Before' });
    const saved = await methods.saveConvo(
      { userId },
      { conversationId, title },
      { titleSource: 'manual', noUpsert: true },
    );
    const stored = await read(conversationId);
    expect(measure(stored)).toEqual(cut);
    expect(saved).toMatchObject({ title: stored.title });
  });

  it('is cut when a chat is created or imported', async () => {
    const [created, imported] = [1, 2].map(() => new mongoose.Types.ObjectId().toString());
    await methods.saveConvo({ userId }, { conversationId: created, title });
    await methods.bulkSaveConvos([{ conversationId: imported, user: userId, title }]);
    expect(measure(await read(created))).toEqual(cut);
    expect(measure(await read(imported))).toEqual(cut);
  });
});

it('keeps a title that fits as it is', async () => {
  const conversationId = new mongoose.Types.ObjectId().toString();
  const title = '标'.repeat(633);
  await methods.saveConvo({ userId }, { conversationId, title });
  expect((await read(conversationId)).title).toBe(title);
});

it.each(['asc', 'desc'] as const)(
  'lists every chat once by title (%s) when longer titles are stored already',
  async (sortDirection) => {
    const user = new mongoose.Types.ObjectId().toString();
    const titles = ['a', 'b', 'c'].map((end) => 'x'.repeat(3000) + end).concat('w', 'y');
    /** Past the schema, as an earlier version stored them. */
    await mongoose.models.Conversation.collection.insertMany(
      titles.map((title, index) => ({
        conversationId: `${user}-${index}`,
        user,
        title,
        endpoint: 'openAI',
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    );

    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await methods.getConvosByCursor(user, {
        limit: 1,
        sortBy: 'title',
        sortDirection,
        cursor,
      });
      seen.push(...page.conversations.map(({ title }) => title ?? ''));
      cursor = page.nextCursor;
    } while (cursor && seen.length <= titles.length);

    const sorted = [...titles].sort();
    expect(seen).toEqual(sortDirection === 'asc' ? sorted : sorted.reverse());
  },
);
