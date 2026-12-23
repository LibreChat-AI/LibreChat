import { hash } from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { getMongoUri } from '../../setup/env';

export { getMongoUri };

async function resolveUserId(db: Db, userEmail: string): Promise<string> {
  const user = await db.collection('users').findOne({ email: userEmail });
  if (!user) {
    throw new Error(`E2E seed: user "${userEmail}" not found`);
  }
  return user._id.toString();
}

/** Connect to the e2e MongoDB, run `fn`, and always close the client. */
export async function withMongo<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new MongoClient(getMongoUri());
  await client.connect();
  try {
    return await fn(client.db());
  } finally {
    await client.close();
  }
}

export interface SeedConvo {
  conversationId: string;
  title: string;
  /** Drives the sidebar date group ("Today", "Previous 7 days", ...). */
  updatedAt: Date;
}

/**
 * Inserts conversation documents directly (bypassing mongoose timestamps) so their
 * `updatedAt` can be backdated into specific sidebar date groups.
 */
export async function seedConversations(userEmail: string, convos: SeedConvo[]): Promise<void> {
  await withMongo(async (db) => {
    const userId = await resolveUserId(db, userEmail);
    const docs = convos.map((convo) => ({
      conversationId: convo.conversationId,
      title: convo.title,
      user: userId,
      endpoint: 'openAI',
      isArchived: false,
      createdAt: convo.updatedAt,
      updatedAt: convo.updatedAt,
      __v: 0,
    }));
    await db.collection('conversations').insertMany(docs);
  });
}

export async function deleteConversations(conversationIds: string[]): Promise<void> {
  await withMongo(async (db) => {
    await db.collection('conversations').deleteMany({ conversationId: { $in: conversationIds } });
  });
}

/** Seed sidebar projects and return their IDs for targeted cleanup. */
export async function seedProjects(userEmail: string, names: string[]): Promise<string[]> {
  return withMongo(async (db) => {
    const user = await resolveUserId(db, userEmail);
    const now = new Date();
    const result = await db.collection('chatprojects').insertMany(
      names.map((name) => ({
        name,
        user,
        description: '',
        instructions: '',
        contextRevision: 0,
        file_ids: [],
        conversationCount: 0,
        lastConversationAt: null,
        lastConversationId: null,
        createdAt: now,
        updatedAt: now,
      })),
    );
    return Object.values(result.insertedIds).map((id) => id.toHexString());
  });
}

export async function deleteProjects(projectIds: string[]): Promise<void> {
  await withMongo((db) =>
    db
      .collection('chatprojects')
      .deleteMany({ _id: { $in: projectIds.map((id) => new ObjectId(id)) } }),
  );
}

export interface SeedMessage {
  messageId: string;
  parentMessageId: string;
  text: string;
  isCreatedByUser: boolean;
  sender: string;
  /** Structured parts, for turns the mock model cannot produce: a summary a
   *  compaction persisted, an error part, an artifact. */
  content?: Record<string, unknown>[];
  /** Why the turn stopped; the hover Continue is offered only for some values. */
  finish_reason?: string;
  /** A turn the server left incomplete, such as one that ran out of agent steps. */
  unfinished?: boolean;
  model?: string;
  /** Attachments on the turn, as the client renders them (an image opens the lightbox). */
  files?: Record<string, unknown>[];
  /** Tool attachments on the turn, such as the web search results behind its sources. */
  attachments?: Record<string, unknown>[];
  /** What the server recorded about the turn, such as the tokens a reply used. */
  metadata?: Record<string, unknown>;
}

/**
 * Inserts message documents directly so specs can build conversations far larger
 * than the mock model could produce through the UI in reasonable time.
 */
export async function seedMessages(
  userEmail: string,
  conversationId: string,
  messages: SeedMessage[],
): Promise<void> {
  await withMongo(async (db) => {
    const userId = await resolveUserId(db, userEmail);
    const start = Date.now();
    const docs = messages.map((message, index) => ({
      ...message,
      conversationId,
      user: userId,
      endpoint: 'openAI',
      error: false,
      unfinished: message.unfinished ?? false,
      createdAt: new Date(start + index * 1000),
      updatedAt: new Date(start + index * 1000),
      __v: 0,
    }));
    await db.collection('messages').insertMany(docs);
  });
}

export async function deleteMessagesByConversation(conversationIds: string[]): Promise<void> {
  await withMongo(async (db) => {
    await db.collection('messages').deleteMany({ conversationId: { $in: conversationIds } });
  });
}

/** Clears every conversation for the user so the seeded date groups are not pushed
 *  below the virtualized viewport by rows left behind by other specs. */
export async function clearUserConversations(userEmail: string): Promise<void> {
  await withMongo(async (db) => {
    const userId = await resolveUserId(db, userEmail);
    await db.collection('conversations').deleteMany({ user: userId });
  });
}

/** Clears every project for the user, which other specs create and leave in the sidebar. */
export async function clearUserProjects(userEmail: string): Promise<void> {
  await withMongo(async (db) => {
    const userId = await resolveUserId(db, userEmail);
    await db.collection('chatprojects').deleteMany({ user: userId });
  });
}

export async function seedPasskey(
  userEmail: string,
  credentialId: string,
  name: string,
): Promise<void> {
  await withMongo(async (db) => {
    const userId = new ObjectId(await resolveUserId(db, userEmail));
    const now = new Date();
    await db.collection('passkeys').insertOne({
      user: userId,
      credentialId,
      publicKey: Buffer.from('e2e-passkey-public-key'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      name,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
      __v: 0,
    });
  });
}

export async function clearUserPasskeys(userEmail: string): Promise<void> {
  await withMongo(async (db) => {
    const userId = new ObjectId(await resolveUserId(db, userEmail));
    await db.collection('passkeys').deleteMany({ user: userId });
  });
}

export async function countUserPasskeys(userId: string): Promise<number> {
  return withMongo((db) =>
    db.collection('passkeys').countDocuments({ user: new ObjectId(userId) }),
  );
}

export async function enableTwoFactorFlag(userEmail: string): Promise<void> {
  await withMongo(async (db) => {
    await db
      .collection('users')
      .updateOne({ email: userEmail }, { $set: { twoFactorEnabled: true } });
  });
}

/** Removes a throwaway user and the records the passkey scenarios create for it. */
export async function deleteUserByEmail(userEmail: string): Promise<void> {
  await withMongo(async (db) => {
    const user = await db.collection('users').findOne({ email: userEmail });
    if (!user) {
      return;
    }
    await Promise.all([
      db.collection('passkeys').deleteMany({ user: user._id }),
      db.collection('sessions').deleteMany({ user: user._id }),
      db.collection('balances').deleteMany({ user: user._id }),
      db.collection('tokens').deleteMany({ userId: user._id }),
    ]);
    await db.collection('users').deleteOne({ _id: user._id });
  });
}

/** Test-only recovery credential, independent of the public reset request response. */
export async function seedPasswordReset(userEmail: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const tokenHash = await hash(token, 4);
  await withMongo(async (db) => {
    const userId = new ObjectId(await resolveUserId(db, userEmail));
    await db.collection('tokens').insertOne({
      userId,
      email: userEmail.toLowerCase(),
      type: 'password_reset',
      token: tokenHash,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 900_000),
    });
  });
  return token;
}

const TERMINAL_TRIGGER_DELIVERY_STATUSES = ['succeeded', 'dead', 'capability_dead'] as const;

export interface DetachedSubagentSettlement {
  childConversationIds: string[];
  activeLeaseCount: number;
  pendingDeliveryCount: number;
}

/**
 * Inspects MongoDB for detached subagent child threads and wake-up trigger
 * deliveries belonging to `parentConversationId`.
 */
export async function readDetachedSubagentSettlement(
  parentConversationId: string,
): Promise<DetachedSubagentSettlement> {
  return withMongo(async (db) => {
    const [children, pendingDeliveryCount] = await Promise.all([
      db
        .collection('conversations')
        .find(
          { 'subagentThread.parentConversationId': parentConversationId },
          { projection: { conversationId: 1, subagentThreadLease: 1 } },
        )
        .toArray(),
      db.collection('agenttriggerdeliveries').countDocuments({
        'envelope.target.conversationId': parentConversationId,
        status: { $nin: [...TERMINAL_TRIGGER_DELIVERY_STATUSES] },
      }),
    ]);

    const childConversationIds = children
      .map((child) => child.conversationId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const activeLeaseCount = children.filter((child) => child.subagentThreadLease != null).length;

    return { childConversationIds, activeLeaseCount, pendingDeliveryCount };
  });
}
