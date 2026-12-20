import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPlaygroundMethods } from './playground';
import { createMessageMethods } from './message';
import { createModels } from '../models';

const scope = { user: 'owner', conversationId: 'conversation' };
const methods = createPlaygroundMethods(mongoose);
let server: MongoMemoryServer;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await Promise.all(
    ['Message', 'Conversation', 'SharedLink'].map((name) => mongoose.models[name].deleteMany({})),
  );
  await mongoose.models.Conversation.create({ ...scope, endpoint: 'agents' });
});

it('repairs expired publications even when the deployment default is off', async () => {
  const { Conversation } = mongoose.models;
  await Conversation.updateOne(scope, {
    $set: {
      playgroundSequence: 1,
      playgroundPublication: {
        owner: 'expired-owner',
        operation: 'expired-operation',
        published: false,
        until: new Date(0),
      },
    },
  });
  const stop = methods.startPlaygroundRecovery(1, false);
  await stop();
  expect(await Conversation.exists({ ...scope, playgroundPublication: { $ne: null } })).toBeNull();
});

it('reads an untouched direct row without probes and fences a touched row when disabled', async () => {
  const identity = { user: scope.user, messageId: 'message' };
  const message = createMessageMethods(mongoose, {
    readPlaygroundMessage: methods.readPlaygroundMessage,
  });
  await mongoose.models.Message.create({ ...scope, ...identity });
  const pointRead = jest.spyOn(mongoose.models.Conversation, 'findOne');
  try {
    await message.getMessage(identity);
    expect(pointRead).not.toHaveBeenCalled();
    await mongoose.models.Conversation.updateOne(scope, { playgroundSequence: 1 });
    await mongoose.models.Message.updateOne(identity, { playgroundSequence: 1 });
    await message.getMessage(identity);
    expect(pointRead).toHaveBeenCalledTimes(2);
  } finally {
    pointRead.mockRestore();
  }
});

it('limits the state to the owner and live conversation', async () => {
  expect(await methods.getPlayground({ ...scope, user: 'someone-else' })).toBeNull();
  await mongoose.models.Conversation.updateOne(scope, { expiredAt: new Date(0) });
  expect(await methods.getPlayground(scope)).toBeNull();
});

it.each([
  { conversation: { endpoint: 'assistants', endpointType: 'openAI' } },
  { conversation: { endpointType: 'azureAssistants' } },
  { message: { endpoint: 'assistants' } },
])('refuses archived history: %j', async ({ conversation, message }) => {
  if (conversation) {
    await mongoose.models.Conversation.updateOne(scope, { $set: conversation });
  }
  if (message) {
    await mongoose.models.Message.create({ ...scope, messageId: 'archived', ...message });
  }
  expect(await methods.getPlayground(scope)).toMatchObject({ reason: 'assistants_history_locked' });
});

it('refuses protected actor history', async () => {
  await mongoose.models.Conversation.collection.updateOne(scope, {
    $set: { endpoint: 'agents', 'agentEventActor.checkpoint': { turn: 1 } },
  });
  expect(await methods.getPlayground(scope)).toMatchObject({ reason: 'agent_history_locked' });
});

it('reports only the ancestry of a persisted summary as covered', async () => {
  await mongoose.models.Message.insertMany([
    { ...scope, messageId: 'root', parentMessageId: 'none' },
    { ...scope, messageId: 'checkpoint', parentMessageId: 'root', summary: 'Earlier turns' },
    { ...scope, messageId: 'later', parentMessageId: 'checkpoint' },
    { ...scope, messageId: 'alternative', parentMessageId: 'root' },
  ]);
  const state = await methods.getPlayground(scope);
  expect(state?.covered.sort()).toEqual(['checkpoint', 'root']);
});

it('keeps message provenance and public share membership out of eligibility', async () => {
  const [shared] = await mongoose.models.Message.insertMany([
    { ...scope, messageId: 'shared', playgroundOrigin: true },
    { ...scope, messageId: 'private', playgroundOrigin: true },
  ]);
  await mongoose.models.SharedLink.create({
    ...scope,
    shareId: 'published',
    messages: [shared._id],
  });
  const state = await methods.getPlayground(scope);
  expect(state).toEqual({ revision: null, covered: [] });
});

it('does not trust manually added provenance from a normal message save', async () => {
  const id = '97eacc2f-4bb9-4c44-8309-ae8a2ba72f78';
  const conversationId = 'c7062f44-a404-4c15-bfeb-3e02bdfecfcf';
  const writes = createMessageMethods(mongoose);
  await writes.saveMessage(
    { userId: scope.user },
    { conversationId, messageId: id, text: 'Original', playgroundOrigin: true },
  );
  const row = await mongoose.models.Message.findOne({ conversationId, messageId: id });
  expect(row).toBeTruthy();
  expect(row.playgroundOrigin).not.toBe(true);
});

it('allows validated edits on published inserts and excludes a turn reserved for recovery', async () => {
  const writes = createMessageMethods(mongoose);
  await mongoose.models.Message.create({
    ...scope,
    messageId: 'manual',
    text: 'Original',
    playgroundOrigin: true,
  });
  await expect(
    writes.updateMessage(scope.user, { messageId: 'manual', text: 'Changed' }),
  ).rejects.toThrow();
  await writes.updateMessage(
    scope.user,
    { messageId: 'manual', text: 'Saved' },
    { editPublishedTurn: true },
  );
  await mongoose.models.Message.updateOne(
    { ...scope, messageId: 'manual' },
    { $set: { playgroundTurn: 'reserved' } },
  );
  await expect(
    writes.updateMessage(
      scope.user,
      { messageId: 'manual', text: 'Stale' },
      { editPublishedTurn: true },
    ),
  ).rejects.toThrow();
  await writes.updateMessage(scope.user, {
    messageId: 'manual',
    feedback: { rating: 'thumbsUp', tag: undefined },
  });
  expect(await mongoose.models.Message.findOne({ ...scope, messageId: 'manual' })).toMatchObject({
    text: 'Saved',
    playgroundOrigin: true,
  });
});
