import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { SessionReadMethods, SessionReaderScope, SessionReadPosition } from './sessionReads';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';
import { createMethods } from './index';

const tenantId = 'session-reader-tenant';
const user = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const scope: SessionReaderScope = {
  userId: String(user),
  tenantId,
  role: 'ADMIN',
  idOnTheSource: null,
};
const conversationId = randomUUID();
const agentId = 'agent_session_reader';
const createdAt = new Date('2026-01-01');

type Events = Awaited<ReturnType<SessionReadMethods['listReadableSessionEvents']>>;
function fresh(page: Events): Exclude<Events, 'stale'> {
  if (page === 'stale') throw new Error('The position is stale');
  return page;
}
const later = new Date('2099-01-01');
const within = <T>(fn: () => Promise<T>) =>
  tenantStorage.run({ tenantId, userId: String(user) }, fn);
const storage = createMethods(mongoose);
const db = storage.createSessionReader();
let mongo: MongoMemoryServer;
let grantId: mongoose.Types.ObjectId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  /** Without `autoIndex: false`, the indexes of every other model are still being built while
   * the tests below record the exact commands sent to the database. */
  await mongoose.connect(mongo.getUri(), { monitorCommands: true, autoIndex: false });
  await Promise.all(
    ['AclEntry', 'Agent', 'Conversation', 'Message', 'Transaction', 'Role', 'Group'].map((name) =>
      mongoose.models[name].createIndexes(),
    ),
  );
  const [agent] = await Promise.all([
    mongoose.models.Agent.collection.insertOne({
      id: agentId,
      tenantId,
      name: 'Visible',
      instructions: 'private agent instructions',
    }),
    mongoose.models.Agent.collection.insertOne({ id: 'agent_denied', tenantId, name: 'Denied' }),
    mongoose.models.Role.collection.insertOne({
      name: 'ADMIN',
      tenantId,
      permissions: { AGENTS: { USE: true } },
    }),
  ]);
  grantId = (
    await mongoose.models.AclEntry.collection.insertOne({
      tenantId,
      principalId: user,
      principalType: PrincipalType.USER,
      resourceId: agent.insertedId,
      resourceType: ResourceType.AGENT,
      permBits: PermissionBits.VIEW,
    })
  ).insertedId;
  const base = {
    user: String(user),
    tenantId,
    agent_id: agentId,
    endpoint: 'agents',
    isTemporary: false,
    title: 'Visible',
    createdAt,
    updatedAt: createdAt,
  };
  await mongoose.models.Conversation.collection.insertMany([
    { ...base, conversationId },
    { ...base, conversationId, tenantId: 'other' },
    { ...base, conversationId, user: String(other) },
    ...[
      { isArchived: true },
      { isTemporary: true, expiredAt: later },
      { expiredAt: createdAt },
      { retentionDeadline: createdAt },
      { subagentThread: { parentConversationId: conversationId } },
      { agentEventBinding: { bindingId: 'hidden' } },
      { agent_id: 'agent_denied' },
      { agent_id: 'ephemeral' },
      { endpoint: 'openAI' },
      { messageDeletionInProgress: 'deleting' },
      { playgroundPublication: { published: false } },
    ].map((fields) => ({ ...base, conversationId: randomUUID(), ...fields })),
  ]);
  const event = {
    tenantId,
    user: String(user),
    conversationId,
    createdAt,
    isTemporary: false,
    unfinished: false,
    isCreatedByUser: false,
  };
  await mongoose.models.Message.collection.insertMany([
    { ...event, messageId: 'first', text: 'User question', isCreatedByUser: true },
    {
      ...event,
      messageId: 'second',
      content: [
        { type: 'tool_call', tool_call: { args: 'secret args', output: 'secret output' } },
        { type: 'think', think: 'secret reasoning' },
        { type: 'text', text: 'Visible answer' },
      ],
      metadata: { key: 'secret metadata' },
    },
    { ...event, messageId: 'private', privateText: 'ciphertext', text: 'owner-only' },
    { ...event, messageId: 'long', text: '🦉'.repeat(1700) },
    ...[
      { unfinished: true },
      { error: true },
      { isTemporary: true, expiredAt: later },
      { expiredAt: createdAt },
      { checkpointReservation: {} },
      { snapshotOwner: {} },
      { playgroundTurn: 'staged' },
      { playgroundEdge: 'staged' },
      { subagentTask: {} },
      { tenantId: 'other' },
      { user: String(other) },
      { trigger: {} },
    ].map((fields, i) => ({ ...event, messageId: `excluded-${i}`, text: 'secret', ...fields })),
  ]);
  const tx = { tenantId, user, conversationId, tokenType: 'prompt', rawAmount: -7, tokenValue: -1 };
  await mongoose.models.Transaction.collection.insertMany([
    tx,
    { ...tx, user: other },
    { ...tx, tenantId: 'other' },
    { ...tx, conversationId: randomUUID() },
    { ...tx, tokenType: 'credits', rawAmount: 100, tokenValue: 100 },
  ]);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('checks current roles and agent grants without an admin or conversation-share override', async () => {
  await within(async () => {
    expect(await db.canReadAgentSessions(scope)).toBe(true);
    const listed = await db.listReadableAgents(scope, 20);
    expect(listed.rows).toEqual([{ id: agentId, name: 'Visible' }]);
    expect(await db.getReadableSession(scope, conversationId)).toMatchObject({
      agentId,
      conversationId,
    });
    const otherOwner = { ...scope, userId: String(other) };
    await expect(db.getReadableSession(otherOwner, conversationId)).rejects.toThrow(
      'Invalid session read scope',
    );
    await tenantStorage.run({ tenantId, userId: String(other) }, async () => {
      expect(await db.getReadableSession(otherOwner, conversationId)).toBeNull();
    });
    await mongoose.models.AclEntry.collection.updateOne(
      { _id: grantId },
      { $set: { expiredAt: new Date(Date.now() - 1000) } },
    );
    try {
      expect(await db.getReadableSession(scope, conversationId)).toBeNull();
    } finally {
      await mongoose.models.AclEntry.collection.updateOne(
        { _id: grantId },
        { $unset: { expiredAt: 1 } },
      );
    }
  });
  await expect(db.getReadableSession(scope, conversationId)).rejects.toThrow(
    'Invalid session read scope',
  );
});

it('walks bounded candidate pages, returning only eligible sessions', async () => {
  await within(async () => {
    const seen: string[] = [];
    let after: SessionReadPosition | undefined;
    for (let i = 0; i < 14; i++) {
      const page = await db.listReadableSessions(scope, 2, after);
      seen.push(...page.rows.map((row) => row.conversationId));
      if (!page.next) break;
      after = page.next;
    }
    expect(seen).toEqual([conversationId]);
  });
});

it('projects committed events in stable order with a fixed query budget', async () => {
  const commands: string[] = [];
  const timeouts: number[] = [];
  const listener = ({
    commandName,
    command,
  }: {
    commandName: string;
    command: { maxTimeMS?: number };
  }) => {
    commands.push(commandName);
    if (command.maxTimeMS != null) timeouts.push(command.maxTimeMS);
  };
  await within(async () => {
    const client = mongoose.connection.getClient();
    client.on('commandStarted', listener);
    try {
      const page = fresh(await db.listReadableSessionEvents(scope, conversationId, 20));
      expect(commands).toEqual(['find', 'find', 'find', 'distinct', 'aggregate', 'find']);
      expect(timeouts).toEqual([2000, 2000, 2000, 2000]);
      expect(page?.next).toBeNull();
      expect(page?.rows).toEqual([
        {
          messageId: 'long',
          createdAt,
          role: 'assistant',
          text: '🦉'.repeat(1600),
          truncated: true,
        },
        { messageId: 'private', createdAt, role: 'assistant', text: '', truncated: false },
        {
          messageId: 'second',
          createdAt,
          role: 'assistant',
          text: 'Visible answer',
          truncated: false,
        },
        { messageId: 'first', createdAt, role: 'user', text: 'User question', truncated: false },
      ]);
    } finally {
      client.off('commandStarted', listener);
    }
    let after: SessionReadPosition | undefined;
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const page = fresh(await db.listReadableSessionEvents(scope, conversationId, 3, after));
      ids.push(...(page?.rows ?? []).map((row) => row.messageId));
      if (!page?.next) break;
      after = page.next;
    }
    expect(ids).toEqual(['long', 'private', 'second', 'first']);
  });
});

it('continues events only from a row of the same chat and owner', async () => {
  const Message = mongoose.models.Message;
  const row = { tenantId, user: String(user), conversationId, createdAt };
  const inserted = await Message.collection.insertMany([
    { ...row, messageId: randomUUID(), conversationId: randomUUID() },
    { ...row, messageId: randomUUID(), user: String(other) },
    { ...row, messageId: randomUUID(), tenantId: 'other' },
    { ...row, messageId: randomUUID(), createdAt: 'not a date' },
  ]);
  try {
    await within(async () => {
      const ids = [...Object.values(inserted.insertedIds), new mongoose.Types.ObjectId()];
      for (const id of ids) {
        const after = { id: String(id) };
        expect(await db.listReadableSessionEvents(scope, conversationId, 20, after)).toBe('stale');
        expect(await db.listReadableSessionEvents(scope, randomUUID(), 20, after)).toBeNull();
      }
    });
  } finally {
    await Message.collection.deleteMany({ _id: { $in: Object.values(inserted.insertedIds) } });
  }
});

it('keeps an owner without a tenant to records without one', async () => {
  const solo = { ...scope, tenantId: undefined };
  const alone = <T>(fn: () => Promise<T>) => tenantStorage.run({ userId: String(user) }, fn);
  const own = randomUUID();
  await alone(async () => {
    expect(await db.canReadAgentSessions(solo)).toBe(false);
    expect((await db.listReadableAgents(solo, 20)).rows).toEqual([]);
    expect((await db.listReadableSessions(solo, 20)).rows).toEqual([]);
    expect(await db.getReadableSession(solo, conversationId)).toBeNull();
  });
  const agent = await mongoose.models.Agent.collection.insertOne({
    id: 'agent_solo',
    name: 'Solo',
  });
  const role = await mongoose.models.Role.collection.insertOne({
    name: 'ADMIN',
    permissions: { AGENTS: { USE: true } },
  });
  const shared = { user: String(user), conversationId: own, createdAt, isTemporary: false };
  await Promise.all([
    mongoose.models.AclEntry.collection.insertOne({
      principalId: user,
      principalType: PrincipalType.USER,
      resourceId: agent.insertedId,
      resourceType: ResourceType.AGENT,
      permBits: PermissionBits.VIEW,
    }),
    mongoose.models.Conversation.collection.insertOne({
      ...shared,
      agent_id: 'agent_solo',
      endpoint: 'agents',
      title: 'Solo chat',
    }),
    mongoose.models.Message.collection.insertMany([
      { ...shared, messageId: 'solo', text: 'Mine', unfinished: false, isCreatedByUser: true },
      {
        ...shared,
        tenantId,
        messageId: 'solo-tenant',
        text: 'secret',
        unfinished: false,
        isCreatedByUser: true,
      },
    ]),
    mongoose.models.Transaction.collection.insertMany([
      { user, conversationId: own, tokenType: 'prompt', rawAmount: -3, tokenValue: -1 },
      { user, conversationId: own, tokenType: 'prompt', rawAmount: -9, tokenValue: -9, tenantId },
    ]),
  ]);
  try {
    await alone(async () => {
      expect(await db.canReadAgentSessions(solo)).toBe(true);
      expect((await db.listReadableAgents(solo, 20)).rows).toEqual([
        { id: 'agent_solo', name: 'Solo' },
      ]);
      const listed = await db.listReadableSessions(solo, 20);
      expect(listed.rows.map((row) => row.conversationId)).toEqual([own]);
      const events = fresh(await db.listReadableSessionEvents(solo, own, 20));
      expect(events?.rows.map(({ text }) => text)).toEqual(['Mine']);
      expect((await db.readSessionUsage(solo, own))?.rows).toEqual([
        { tokenType: 'prompt', rawAmount: -3, tokenValue: -1 },
      ]);
    });
    await within(async () => {
      expect(await db.getReadableSession(scope, own)).toBeNull();
      await expect(db.getReadableSession(solo, own)).rejects.toThrow('Invalid session read scope');
    });
  } finally {
    await Promise.all([
      mongoose.models.Agent.collection.deleteOne({ _id: agent.insertedId }),
      mongoose.models.Role.collection.deleteOne({ _id: role.insertedId }),
      mongoose.models.AclEntry.collection.deleteOne({ resourceId: agent.insertedId }),
      mongoose.models.Conversation.collection.deleteOne({ conversationId: own }),
      mongoose.models.Message.collection.deleteMany({ conversationId: own }),
      mongoose.models.Transaction.collection.deleteMany({ conversationId: own }),
    ]);
  }
});

it('reads records saved before isTemporary and unfinished existed', async () => {
  const { Conversation, Message } = mongoose.models;
  const [missing, empty] = [randomUUID(), randomUUID()];
  const chat = {
    user: String(user),
    tenantId,
    agent_id: agentId,
    endpoint: 'agents',
    title: 'Legacy',
    createdAt,
    updatedAt: createdAt,
  };
  const hiddenChats = [
    { expiredAt: later },
    { expiredAt: createdAt },
    { isTemporary: null, expiredAt: later },
    { isTemporary: true },
    { retentionDeadline: createdAt },
    { isArchived: true },
    { messageDeletionInProgress: { startedAt: createdAt } },
    { subagentThread: { parentConversationId: conversationId } },
    { agentEventBinding: { bindingId: 'legacy-event' } },
    { playgroundPublication: { until: later } },
    { agent_id: 'agent_denied' },
    { tenantId: 'other' },
    { user: String(other) },
  ].map((fields) => ({ ...chat, conversationId: randomUUID(), ...fields }));
  const kept = { ...chat, conversationId: randomUUID(), isTemporary: false, expiredAt: later };
  const message = {
    tenantId,
    user: String(user),
    conversationId: missing,
    createdAt,
    isCreatedByUser: false,
    text: 'Legacy answer',
  };
  const chats = await Conversation.collection.insertMany([
    { ...chat, conversationId: missing },
    { ...chat, conversationId: empty, isTemporary: null, expiredAt: null },
    kept,
    ...hiddenChats,
  ]);
  const messages = await Message.collection.insertMany([
    { ...message, messageId: 'legacy-missing' },
    {
      ...message,
      messageId: 'legacy-null',
      isTemporary: null,
      expiredAt: null,
      unfinished: null,
    },
    { ...message, messageId: 'legacy-kept', isTemporary: false, expiredAt: later },
    { ...message, messageId: 'legacy-private', privateText: 'secret' },
    ...[
      { unfinished: true },
      { expiredAt: later },
      { expiredAt: createdAt },
      { isTemporary: null, expiredAt: later },
      { isTemporary: true },
      { isTemporary: false, expiredAt: createdAt },
      { tenantId: 'other' },
      { user: String(other) },
    ].map((fields, index) => ({ ...message, messageId: `legacy-hidden-${index}`, ...fields })),
  ]);
  const commands: string[] = [];
  const listener = ({ commandName }: { commandName: string }) => commands.push(commandName);
  const client = mongoose.connection.getClient();
  try {
    await within(async () => {
      client.on('commandStarted', listener);
      try {
        await db.listReadableSessions(scope, 20);
        expect(commands).toEqual(['find', 'find', 'find', 'find', 'distinct']);
        commands.length = 0;
        await db.listReadableSessionEvents(scope, missing, 20);
        expect(commands).toEqual(['find', 'find', 'find', 'distinct', 'aggregate', 'find']);
      } finally {
        client.off('commandStarted', listener);
      }

      const seen: string[] = [];
      let hiddenPages = 0;
      let after: SessionReadPosition | undefined;
      do {
        const page = await db.listReadableSessions(scope, 2, after);
        seen.push(...page.rows.map((row) => row.conversationId));
        if (!page.rows.length && page.next) hiddenPages++;
        after = page.next ?? undefined;
      } while (after);
      expect(seen).toEqual([kept.conversationId, empty, missing, conversationId]);
      expect(hiddenPages).toBeGreaterThan(0);
      for (const id of [missing, empty, kept.conversationId]) {
        expect(await db.getReadableSession(scope, id)).toMatchObject({ conversationId: id });
      }
      for (const hidden of hiddenChats) {
        expect(await db.getReadableSession(scope, hidden.conversationId)).toBeNull();
      }

      const events: Array<[string, string]> = [];
      hiddenPages = 0;
      after = undefined;
      do {
        const page = fresh(await db.listReadableSessionEvents(scope, missing, 2, after));
        events.push(
          ...(page?.rows ?? []).map(({ messageId, text }): [string, string] => [messageId, text]),
        );
        if (!page?.rows.length && page?.next) hiddenPages++;
        after = page?.next ?? undefined;
      } while (after);
      expect(events).toEqual([
        ['legacy-private', ''],
        ['legacy-kept', 'Legacy answer'],
        ['legacy-null', 'Legacy answer'],
        ['legacy-missing', 'Legacy answer'],
      ]);
      expect(hiddenPages).toBeGreaterThan(0);
    });
  } finally {
    await Promise.all([
      Conversation.collection.deleteMany({ _id: { $in: Object.values(chats.insertedIds) } }),
      Message.collection.deleteMany({ _id: { $in: Object.values(messages.insertedIds) } }),
    ]);
  }
});

it('returns only session-attributable prompt/completion rows', async () => {
  await within(async () => {
    expect(await db.readSessionUsage(scope, conversationId)).toEqual({
      rows: [{ tokenType: 'prompt', rawAmount: -7, tokenValue: -1 }],
      capped: false,
    });
    expect(await db.readSessionUsage(scope, randomUUID())).toBeNull();
  });
});

it('applies overrides to Mongo queries without changing authorization, paging or private text isolation', async () => {
  const reader = storage.createSessionReader({
    timeoutMs: 4000,
    ledgerRows: 1,
    excerptChars: 3,
    excerptParts: 2,
  });
  const tx = await mongoose.models.Transaction.collection.insertOne({
    tenantId,
    user,
    conversationId,
    tokenType: 'completion',
    rawAmount: -4,
    tokenValue: -2,
  });
  const commands: Array<{ find?: string; aggregate?: string; maxTimeMS?: number; limit?: number }> =
    [];
  const listener = ({ command }: { command: (typeof commands)[number] }) => {
    if (command.maxTimeMS != null) commands.push(command);
  };
  const client = mongoose.connection.getClient();
  client.on('commandStarted', listener);
  try {
    await within(async () => {
      await expect(reader.canReadAgentSessions(scope)).resolves.toBe(true);
      await expect(reader.readSessionUsage(scope, conversationId)).resolves.toEqual({
        rows: [{ tokenType: 'completion', rawAmount: -4, tokenValue: -2 }],
        capped: true,
      });
      const page = fresh(await reader.listReadableSessionEvents(scope, conversationId, 20));
      expect(page?.next).toBeNull();
      expect(
        page?.rows.map(({ messageId, text, truncated, redactionText }) => ({
          messageId,
          text,
          truncated,
          redactionText,
        })),
      ).toEqual([
        {
          messageId: 'long',
          text: '🦉'.repeat(3),
          truncated: true,
          redactionText: '🦉'.repeat(1600),
        },
        { messageId: 'private', text: '', truncated: false, redactionText: '' },
        { messageId: 'second', text: '', truncated: true, redactionText: 'Visible answer' },
        { messageId: 'first', text: 'Use', truncated: true, redactionText: 'User question' },
      ]);
      await expect(reader.listReadableSessionEvents(scope, conversationId, 21)).rejects.toThrow(
        'Invalid session read limit',
      );
      await expect(
        reader.readSessionUsage({ ...scope, userId: String(other) }, conversationId),
      ).rejects.toThrow('Invalid session read scope');
    });
    expect(commands).toHaveLength(9);
    expect(commands.every(({ maxTimeMS }) => maxTimeMS === 4000)).toBe(true);
    expect(commands).toContainEqual(expect.objectContaining({ find: 'transactions', limit: 2 }));
  } finally {
    client.off('commandStarted', listener);
    await mongoose.models.Transaction.collection.deleteOne({ _id: tx.insertedId });
  }
});

it.each([
  ['with a tenant', tenantId],
  ['without tenants', undefined],
])('finds a chat whose agent the owner may not use only when asked to, %s', async (_label, own) => {
  const { Agent, AclEntry, Conversation, Message, Transaction } = mongoose.models;
  const owner = new mongoose.Types.ObjectId();
  const userId = String(owner);
  const mine: SessionReaderScope = { ...scope, userId, tenantId: own };
  const owned = own ? { tenantId: own } : {};
  const run = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId: own, userId }, fn);
  const [allowed, revoked, deleted, archived] = Array.from({ length: 4 }, () => randomUUID());
  const base = {
    ...owned,
    user: userId,
    endpoint: 'agents',
    isTemporary: false,
    createdAt,
    updatedAt: createdAt,
  };
  const title = 'T'.repeat(300);
  const { insertedId } = await Agent.collection.insertOne({ ...owned, id: 'agent_kept' });
  await Promise.all([
    Agent.collection.insertOne({ ...owned, id: 'agent_revoked' }),
    AclEntry.collection.insertOne({
      ...owned,
      principalId: owner,
      principalType: PrincipalType.USER,
      resourceId: insertedId,
      resourceType: ResourceType.AGENT,
      permBits: PermissionBits.VIEW,
    }),
    Conversation.collection.insertMany([
      { ...base, conversationId: allowed, agent_id: 'agent_kept', title: 'Kept' },
      { ...base, conversationId: revoked, agent_id: 'agent_revoked', title },
      { ...base, conversationId: deleted, agent_id: 'agent_gone', title: 'Gone' },
      { ...base, conversationId: archived, agent_id: 'agent_gone', isArchived: true },
    ]),
    Message.collection.insertOne({
      ...base,
      conversationId: revoked,
      messageId: `locked-${userId}`,
      text: 'Mine',
      isCreatedByUser: true,
    }),
    Transaction.collection.insertOne({
      ...owned,
      user: owner,
      conversationId: revoked,
      tokenType: 'prompt',
      rawAmount: -3,
    }),
  ]);
  await run(async () => {
    const kept = expect.objectContaining({ conversationId: allowed, title: 'Kept' });
    expect((await db.listReadableSessions(mine, 20)).rows).toEqual([kept]);
    const locked = { createdAt, updatedAt: createdAt, locked: true };
    expect((await db.listReadableSessions(mine, 20, undefined, true)).rows).toEqual([
      { conversationId: deleted, ...locked },
      { conversationId: revoked, ...locked },
      kept,
    ]);

    expect(await db.checkSession(mine, allowed)).toMatchObject({ locked: false, title: 'Kept' });
    expect(await db.checkSession(mine, deleted)).toMatchObject({ locked: true });
    expect(await db.checkSession(mine, archived)).toBeNull();
    expect(await db.checkSession(mine, conversationId)).toBeNull();
    expect(await db.checkSession(mine, randomUUID())).toBeNull();

    expect(await db.getReadableSession(mine, revoked)).toBeNull();
    expect(await db.listReadableSessionEvents(mine, revoked, 20)).toBeNull();
    expect(await db.readSessionUsage(mine, revoked)).toBeNull();

    const access = await db.checkSession(mine, revoked);
    if (!access) throw new Error('Expected the locked chat');
    expect(access).toMatchObject({ locked: true, title });
    const events = fresh(await db.listReadableSessionEvents(mine, revoked, 20, undefined, access));
    expect(events?.rows).toMatchObject([{ text: 'Mine' }]);
    expect((await db.readSessionUsage(mine, revoked, access))?.rows).toHaveLength(1);

    /** Neither a check of another chat nor one this reader did not make opens a chat. */
    expect(await db.readSessionUsage(mine, deleted, access)).toBeNull();
    expect(await db.readSessionUsage(mine, revoked, { ...access })).toBeNull();
    await Conversation.collection.updateOne(
      { conversationId: revoked },
      { $set: { agent_id: 'agent_gone' } },
    );
    expect(await db.listReadableSessionEvents(mine, revoked, 20, undefined, access)).toBeNull();
    expect(await db.readSessionUsage(mine, revoked, access)).toBeNull();
  });
});
