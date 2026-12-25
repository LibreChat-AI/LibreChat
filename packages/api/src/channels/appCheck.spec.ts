import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { AgentChannelRecord } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';
import { verifySlackChannelToken } from './service';
import { createSlackAppCheck } from './appCheck';

const tenantId = 'tenant-app-check';
const token = 'xoxb-stored-token';
const RETRY_MS = 30_000;
let mongo: MongoMemoryServer;
let db: ReturnType<typeof createMethods>;
let clock: number;
let slack: jest.SpiedFunction<typeof fetch>;
let onError: jest.Mock<void, [unknown]>;
/** What Slack answers to `bots.info`; `auth.test` always names the bot. */
let bot: () => Promise<Response>;

const names = (appId: string) => async () =>
  Response.json({ ok: true, bot: { id: 'B1', app_id: appId } });
/** One server process: nothing but the database is shared with another. */
const server = () => {
  const check = createSlackAppCheck({
    channels: db,
    decrypt: async (value) => value.replace('encrypted:', ''),
    verify: verifySlackChannelToken,
    onError,
    now: () => clock,
  });
  return (limit = 10) => check(limit, RETRY_MS);
};
const add = (channelId: string, change: Partial<AgentChannelRecord> = {}) =>
  tenantStorage.run({ tenantId }, () =>
    db.createAgentChannel({
      channelId,
      tenantId,
      agentId: 'agent',
      createdBy: 'owner',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: `${channelId}-revision`,
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'U1' },
      encryptedBotToken: `encrypted:${token}`,
      ...change,
    }),
  );
const stored = (channelId: string) => runAsSystem(async () => db.getAgentChannel(channelId));

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  await mongoose.models.AgentChannel.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => mongoose.models.AgentChannel.deleteMany({}));
  clock = Date.now();
  onError = jest.fn();
  bot = names('A1');
  slack = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url) =>
      String(url).includes('auth.test')
        ? Response.json({ ok: true, team_id: 'T1', user_id: 'U1', bot_id: 'B1' })
        : bot(),
    );
});
afterEach(() => slack.mockRestore());

it('confirms channels nobody has written in, and keeps the revision their links are bound to', async () => {
  await add('one');
  await add('two');
  await expect(server()()).resolves.toBe(true);
  for (const id of ['one', 'two'])
    expect(await stored(id)).toMatchObject({
      status: 'active',
      revision: `${id}-revision`,
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'U1', appIdVerified: true },
    });
  expect(await stored('one')).not.toHaveProperty('appCheckAt');
});

it('asks Slack once for each channel when several servers check at once', async () => {
  for (const id of ['one', 'two', 'three']) await add(id);
  await Promise.all([server()(), server()(), server()()]);
  // `auth.test` and `bots.info` for each channel.
  expect(slack).toHaveBeenCalledTimes(6);
  for (const id of ['one', 'two', 'three'])
    expect((await stored(id))?.slack?.appIdVerified).toBe(true);
});

it('says that more channels are due when a page is full', async () => {
  for (const id of ['one', 'two', 'three']) await add(id);
  const check = server();
  await expect(check(2)).resolves.toBe(false);
  await expect(check(2)).resolves.toBe(true);
  expect(slack).toHaveBeenCalledTimes(6);
});

it.each<[string, () => Promise<Response>]>([
  ['is unreachable', () => Promise.reject(new TypeError('fetch failed'))],
  ['limits the rate', async () => new Response('', { status: 429 })],
  ['misses a scope', async () => Response.json({ ok: false, error: 'missing_scope' })],
])('leaves the channel as it is while Slack %s, and asks again later', async (_name, answer) => {
  await add('one');
  bot = answer;
  await server()();
  const waiting = await stored('one');
  expect(waiting).toMatchObject({ status: 'active', revision: 'one-revision' });
  expect(waiting?.slack).not.toHaveProperty('appIdVerified');
  expect(waiting?.encryptedBotToken).toBe(`encrypted:${token}`);
  expect(
    JSON.stringify(onError.mock.calls.map(([error]) => getSafeErrorMetadata(error))),
  ).not.toContain(token);

  bot = names('A1');
  slack.mockClear();
  clock += RETRY_MS - 1;
  await server()();
  expect(slack).not.toHaveBeenCalled();
  clock += 1;
  await server()();
  expect((await stored('one'))?.slack?.appIdVerified).toBe(true);
});

it('records that Slack names another app, and does not ask again', async () => {
  await add('one');
  bot = names('AOTHER');
  await server()();
  expect(await stored('one')).toMatchObject({
    status: 'active',
    slack: { appId: 'A1', appIdVerified: false },
  });
  slack.mockClear();
  clock += 100 * RETRY_MS;
  await server()();
  expect(slack).not.toHaveBeenCalled();
});

it('never asks Slack about a channel that is verified, managed, not active or without a token', async () => {
  const own = { teamId: 'T1', appId: 'A1', botUserId: 'U1' };
  await add('verified', { slack: { ...own, appIdVerified: true } });
  await add('disabled', { status: 'disabled' });
  await add('pending', { status: 'pending_install', slack: undefined });
  await add('bare', { encryptedBotToken: undefined });
  await add('managed', { status: 'disabled', encryptedBotToken: undefined, workspaceId: 'W1' });
  await runAsSystem(async () =>
    mongoose.models.AgentChannel.updateOne({ channelId: 'managed' }, { status: 'active' }),
  );
  await expect(server()()).resolves.toBe(true);
  expect(slack).not.toHaveBeenCalled();
});

it.each<[string, Partial<AgentChannelRecord>]>([
  ['its token', { encryptedBotToken: 'encrypted:xoxb-next' }],
  ['its revision', { revision: 'next' }],
  ['its status', { status: 'disabled' }],
])('drops the answer when the channel changed %s meanwhile', async (_name, change) => {
  await add('one');
  bot = async () => {
    await runAsSystem(async () =>
      mongoose.models.AgentChannel.updateOne({ channelId: 'one' }, { $set: change }),
    );
    return names('A1')();
  };
  await server()();
  expect((await stored('one'))?.slack).not.toHaveProperty('appIdVerified');
});
