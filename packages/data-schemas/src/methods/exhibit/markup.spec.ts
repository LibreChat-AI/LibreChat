import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { ContentTypes } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IArtifactMarkup, SaveArtifactMarkupInput } from '~/types/exhibit';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { mentionedMarkup } from './markup';
import { createMethods } from '~/methods';
import { createModels } from '~/models';
import logger from '~/config/winston';

const DAY = 86_400_000;
const endpoint = 'agents';
const me = new mongoose.Types.ObjectId().toString();
const other = new mongoose.Types.ObjectId().toString();
const drawing: SaveArtifactMarkupInput = {
  artifactId: 'one',
  number: 3,
  user: me,
  size: [800, 600],
  marks: [{ type: 'box', box: [20, 140, 900, 240], element: { name: 'section#pricing' } }],
};

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let models: ReturnType<typeof createModels>;
let Markup: mongoose.Model<IArtifactMarkup>;

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  models = createModels(mongoose);
  Markup = models.ArtifactMarkup;
  methods = createMethods(mongoose);
  await Markup.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(
    [Markup, models.Conversation, models.Message].map((model) => model.collection.deleteMany({})),
  );
});

const save = (input: Partial<SaveArtifactMarkupInput> = {}) =>
  methods.saveArtifactMarkup({ ...drawing, ...input });
const find = (markupId: string) => Markup.findOne({ markupId }).lean<IArtifactMarkup>();
const asking = (id: string) => `Change the artifact "Sales" where I marked it:\n1. Bigger\n(${id})`;

async function send(
  text: string,
  {
    user = me,
    chat = randomUUID() as string,
    expiredAt,
  }: Partial<{
    user: string;
    chat: string;
    expiredAt: Date;
  }> = {},
): Promise<string> {
  await methods.saveMessage(
    { userId: user, ...(expiredAt && { expiredAt, isTemporary: true }) },
    { messageId: randomUUID(), conversationId: chat, text, isCreatedByUser: true },
  );
  await models.Conversation.create({ conversationId: chat, user, endpoint, expiredAt });
  return chat;
}

const sweep = () =>
  runAsSystem(async () => {
    for (const due of await methods.listDueArtifactMarkup(10)) {
      await methods.checkArtifactMarkup(due);
    }
  });

it('ends after a day when it is not sent', async () => {
  const id = await save();
  expect(id).toMatch(/^mk_[0-9a-f]{16}$/);
  const row = await find(id);
  expect(row).toMatchObject({ ...drawing, user: expect.anything(), chats: [] });
  expect(row?.checkAt).toBeUndefined();
  const left = (row?.expiresAt?.getTime() ?? 0) - Date.now();
  expect(left).toBeGreaterThan(DAY - 60_000);
  expect(left).toBeLessThanOrEqual(DAY);

  expect(await methods.getArtifactMarkup({ markupId: id, user: me })).toMatchObject({
    marks: drawing.marks,
  });
  await Markup.updateOne({ markupId: id }, { $set: { expiresAt: new Date(0) } });
  expect(await methods.getArtifactMarkup({ markupId: id, user: me })).toBeNull();
});

it('keeps only live drawings mentioned before the database removes ended rows', async () => {
  const [expired, ended, live] = await Promise.all([save(), save(), save()]);
  await Markup.updateOne({ markupId: expired }, { $set: { expiresAt: new Date(0) } });
  await Markup.updateOne({ markupId: ended }, { $set: { endsAt: new Date(0) } });
  const chat = await send([expired, ended, live].map(asking).join('\n'));
  expect(await methods.getArtifactMarkup({ markupId: expired, user: me })).toBeNull();
  expect((await find(ended))?.chats ?? []).toEqual([]);
  expect((await find(live))?.chats).toEqual([chat]);
  expect((await find(live))?.expiresAt).toBeUndefined();
});

it('is only read by the person who drew it, in their tenant', async () => {
  const id = await save();
  expect(await methods.getArtifactMarkup({ markupId: id, user: other })).toBeNull();
  await tenantStorage.run({ tenantId: 'elsewhere' }, async () => {
    expect(await methods.getArtifactMarkup({ markupId: id, user: me })).toBeNull();
  });
});

it('finds ids in a text and in what was steered into an answer, and nothing else', () => {
  const id = 'mk_0123456789abcdef';
  expect(mentionedMarkup({ text: `(${id}) ${id}` })).toEqual([id]);
  const content = [
    { type: ContentTypes.TEXT, text: 'mk_ffffffffffffffff' },
    { type: ContentTypes.STEER, steer: asking(id) },
    null,
  ];
  expect(mentionedMarkup({ text: '', content })).toEqual([id]);
  expect(mentionedMarkup({ text: 'mk_1 xmk_0123456789abcdef mk_0123456789abcdef0' })).toEqual([]);
  expect(mentionedMarkup({ content: 'text' })).toEqual([]);
});

it('stays with the chat it was sent in, and goes with it', async () => {
  const id = await save();
  const chat = await send(asking(id));
  const row = await find(id);
  expect(row?.chats).toEqual([chat]);
  expect(row?.expiresAt).toBeUndefined();

  const unsent = await save();
  await methods.deleteConvos(me, { conversationId: chat });
  expect(await find(id)).toBeNull();
  expect(await find(unsent)).not.toBeNull();
});

it('is kept when it is steered into an answer', async () => {
  const id = await save();
  const chat = randomUUID();
  await methods.saveMessage(
    { userId: me },
    {
      messageId: randomUUID(),
      conversationId: chat,
      isCreatedByUser: false,
      text: '',
      content: [{ type: ContentTypes.STEER, [ContentTypes.STEER]: asking(id), steerId: 's' }],
    },
  );
  expect((await find(id))?.chats).toEqual([chat]);
});

it('is kept while its message waits in the queue', async () => {
  const id = await save();
  const chat = randomUUID();
  await methods.enqueueAgentQueuedTurn({
    user: new mongoose.Types.ObjectId(me),
    conversationId: chat,
    agentId: 'agent',
    parentMessageId: 'parent',
    clientRequestId: 'request',
    text: asking(id),
  });
  const row = await find(id);
  expect(row?.chats).toEqual([chat]);
  expect(row?.expiresAt).toBeUndefined();
});

it('stays until the last copy of its chat is gone', async () => {
  const id = await save();
  const chat = await send(asking(id));
  const copy = randomUUID();
  await methods.bulkSaveMessages([
    { messageId: randomUUID(), conversationId: copy, user: me, text: asking(id) },
  ]);
  await models.Conversation.create({ conversationId: copy, user: me, endpoint });
  expect((await find(id))?.chats).toEqual([chat, copy]);

  await methods.deleteConvos(me, { conversationId: chat });
  expect((await find(id))?.chats).toEqual([copy]);
  await methods.deleteConvos(me, { conversationId: copy });
  expect(await find(id)).toBeNull();
});

it('keeps a drawing through deletion and expiry until the last of more than twenty chats goes', async () => {
  const id = await save();
  const otherDrawing = await save();
  const chats = Array.from({ length: 20 }, () => randomUUID());
  await models.Conversation.insertMany(
    chats.map((conversationId) => ({ conversationId, user: me, endpoint })),
  );
  await methods.bulkSaveMessages(
    chats.map((conversationId) => ({
      messageId: randomUUID(),
      conversationId,
      user: me,
      text: [asking(id), asking(otherDrawing)].join('\n'),
    })),
  );
  const copy = await send(asking(id));
  expect((await find(id))?.chats).toContain(copy);
  // Simulate an existing drawing whose list stopped at twenty.
  await Markup.updateMany(
    { markupId: { $in: [id, otherDrawing] } },
    { chats, checkAt: new Date(0) },
  );
  await models.Conversation.updateMany(
    { conversationId: { $in: chats } },
    { expiredAt: new Date(0) },
  );
  await runAsSystem(async () =>
    methods.checkArtifactMarkup(await methods.listDueArtifactMarkup(10)),
  );
  expect(await find(id)).not.toBeNull();
  expect(await find(otherDrawing)).toBeNull();
  await models.Conversation.updateMany(
    { conversationId: { $in: chats } },
    { $unset: { expiredAt: 1 } },
  );
  await Markup.updateOne({ markupId: id }, { chats });
  await methods.deleteConvos(me, { conversationId: { $in: chats } });
  expect(await find(id)).not.toBeNull();
  await methods.deleteConvos(me, { conversationId: copy });
  expect(await find(id)).toBeNull();
});

it('keeps a drawing whose only live copy is steered into an answer', async () => {
  const id = await save();
  const dead = await send(asking(id), { expiredAt: new Date(0) });
  const live = randomUUID();
  await methods.saveMessage(
    { userId: me },
    {
      messageId: randomUUID(),
      conversationId: live,
      isCreatedByUser: false,
      text: '',
      content: [{ type: ContentTypes.STEER, [ContentTypes.STEER]: asking(id), steerId: 's' }],
    },
  );
  await models.Conversation.create({ conversationId: live, user: me, endpoint });
  // Simulate a chats list that stopped before the steered copy was recorded.
  await Markup.updateOne({ markupId: id }, { chats: [dead], checkAt: new Date(0) });
  await sweep();
  expect((await find(id))?.chats).toEqual([live]);
});

it('is not touched by a message of somebody else', async () => {
  const id = await save();
  const chat = await send(asking(id), { user: other });
  await methods.bulkSaveMessages([
    { messageId: randomUUID(), conversationId: randomUUID(), user: other, text: asking(id) },
  ]);
  const row = await find(id);
  expect(row?.chats).toEqual([]);
  expect(row?.expiresAt).toBeDefined();
  await methods.deleteConvos(other, { conversationId: chat });
  expect(await find(id)).not.toBeNull();
});

it('asks the database nothing for a message without a drawing', async () => {
  const update = jest.spyOn(Markup, 'updateMany');
  await send('Make the mk_ table bigger');
  expect(update).not.toHaveBeenCalled();
});

it('goes after a chat that ended by itself', async () => {
  const id = await save();
  const expiredAt = new Date(Date.now() + 60_000);
  const chat = await send(asking(id), { expiredAt });
  expect((await find(id))?.checkAt).toEqual(expiredAt);
  await sweep();
  expect(await find(id)).not.toBeNull();

  /** The database removes an ended chat with a delay: it counts as gone before that. */
  await models.Conversation.updateOne({ conversationId: chat }, { expiredAt: new Date(0) });
  await Markup.updateOne({ markupId: id }, { checkAt: new Date(0) });
  await sweep();
  expect(await find(id)).toBeNull();
});

it('looks again later while a chat is there, and sooner when that chat will end', async () => {
  const id = await save();
  const chat = await send(asking(id));
  const due = () => Markup.updateOne({ markupId: id }, { checkAt: new Date(0) });
  await due();
  await sweep();
  expect((await find(id))?.checkAt?.getTime()).toBeGreaterThan(Date.now() + 29 * DAY);

  const expiredAt = new Date(Date.now() + DAY);
  await models.Conversation.updateOne({ conversationId: chat }, { expiredAt });
  await due();
  await sweep();
  expect((await find(id))?.checkAt).toEqual(expiredAt);
});

it('survives a check that a new chat overtakes', async () => {
  const id = await save();
  await methods.saveMessage(
    { userId: me },
    { messageId: randomUUID(), conversationId: randomUUID(), text: asking(id) },
  );
  await Markup.updateOne({ markupId: id }, { checkAt: new Date(0) });
  const [due] = await methods.listDueArtifactMarkup(1);
  const chat = await send(asking(id));
  await methods.checkArtifactMarkup(due);
  expect((await find(id))?.chats).toContain(chat);
});

it('keeps the end that the deployment sets', async () => {
  const endsAt = new Date(Date.now() + 5 * DAY);
  const id = await save({ endsAt });
  await send(asking(id));
  expect((await find(id))?.endsAt).toEqual(endsAt);
  await Markup.updateOne({ markupId: id }, { endsAt: new Date(0) });
  expect(await methods.getArtifactMarkup({ markupId: id, user: me })).toBeNull();
});

it('goes with the account and with the artifact', async () => {
  const [mine, theirs] = [await save(), await save({ user: other })];
  await methods.deleteUserArtifacts(me);
  expect(await find(mine)).toBeNull();
  expect(await find(theirs)).not.toBeNull();

  const artifact = await models.Artifact.create({
    artifactId: 'one',
    title: 'Sales',
    kind: 'html',
    author: me,
    deletingAt: new Date(),
  });
  await methods.purgeArtifact(artifact.toObject());
  expect(await find(theirs)).toBeNull();
});
