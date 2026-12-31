import { tenantStorage } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type { Redis, Cluster } from 'ioredis';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { clearRedisTestPrefix } from './helpers/redis';

jest.spyOn(console, 'log').mockImplementation();

const pendingAction = (
  streamId: string,
  expiresAt = Date.now() + 60_000,
): Agents.PendingAction => ({
  actionId: `action-${streamId}`,
  streamId,
  conversationId: streamId,
  payload: {
    type: 'ask_user_question',
    question: { question: 'Approve?' },
  },
  createdAt: Date.now(),
  expiresAt,
});

describe('waitingJobIds with RedisJobStore', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let ioredisClient: Redis | Cluster | null = null;
  let RedisJobStoreCtor: typeof import('~/stream/implementations/RedisJobStore').RedisJobStore;
  const testPrefix = `Waiting-Chats-Test-${process.pid}`;

  beforeAll(async () => {
    originalEnv = { ...process.env };
    process.env.USE_REDIS = 'true';
    process.env.USE_REDIS_CLUSTER = 'false';
    process.env.REDIS_URI = process.env.REDIS_URI ?? 'redis://127.0.0.1:6379';
    process.env.REDIS_KEY_PREFIX = testPrefix;
    process.env.REDIS_PING_INTERVAL = '0';
    process.env.REDIS_RETRY_MAX_ATTEMPTS = '5';
    jest.resetModules();

    const clients = await import('../../cache/redisClients');
    ioredisClient = clients.ioredisClient;
    ({ RedisJobStore: RedisJobStoreCtor } = await import('~/stream/implementations/RedisJobStore'));
  });

  afterEach(async () => {
    if (!ioredisClient) {
      return;
    }
    const keyPrefix = String(ioredisClient.options.keyPrefix ?? '');
    await clearRedisTestPrefix(ioredisClient, keyPrefix);
  });

  afterAll(async () => {
    if (ioredisClient) {
      const keyPrefix = String(ioredisClient.options.keyPrefix ?? '');
      await clearRedisTestPrefix(ioredisClient, keyPrefix);
      await ioredisClient.quit().catch(() => undefined);
    }
    process.env = originalEnv;
  });

  it('scopes waitingJobIds per user and tenant without extra Redis reads', async () => {
    if (!ioredisClient) {
      return;
    }
    const jobStore = new RedisJobStoreCtor(ioredisClient, { completedTtl: 60 });
    const manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore,
      eventTransport: new InMemoryEventTransport(),
      isRedis: true,
      cleanupOnComplete: false,
    });
    manager.initialize();

    try {
      const pause = async (
        streamId: string,
        userId: string,
        conversationId: string,
        opts: {
          tenantId?: string;
          expiresAt?: number;
          writesChat?: true;
          subagentTaskId?: string;
          isTemporary?: boolean;
          retentionExpiresAt?: string;
        } = {},
      ) => {
        const create = () =>
          manager.createJob(streamId, userId, conversationId, {
            initialMetadata: {
              ...(opts.writesChat && { writesChat: true }),
              ...(opts.isTemporary !== undefined && { isTemporary: opts.isTemporary }),
              ...(opts.retentionExpiresAt !== undefined && {
                retentionExpiresAt: opts.retentionExpiresAt,
              }),
              ...(opts.subagentTaskId && {
                subagentTaskId: opts.subagentTaskId,
                subagentParentConversationId: 'parent',
              }),
            },
          });
        const { createdAt } = await (opts.tenantId
          ? tenantStorage.run({ tenantId: opts.tenantId }, create)
          : create());
        await jobStore.updateJob(
          streamId,
          {
            status: 'requires_action',
            pendingAction: pendingAction(streamId, opts.expiresAt),
          },
          createdAt,
        );
      };

      await manager.createJob('run-1', 'user-1', 'run-1');
      await pause('wait-1', 'user-1', 'wait-1');
      await pause('expired-1', 'user-1', 'expired-1', { expiresAt: Date.now() - 1_000 });
      await pause('temp-1', 'user-1', 'temp-1', { isTemporary: true });
      await pause('retention-expired-1', 'user-1', 'retention-expired-1', {
        retentionExpiresAt: new Date(Date.now() - 1_000).toISOString(),
      });
      await pause('child-1', 'user-1', 'child-1', { subagentTaskId: 'task-1' });
      await pause('resp_1', 'user-1', 'api-chat', { writesChat: true });
      await pause('other-user-wait', 'user-2', 'other-user-wait');
      await pause('tenant-a-wait', 'user-1', 'tenant-a-wait', { tenantId: 'tenant-a' });
      await pause('tenant-b-wait', 'user-1', 'tenant-b-wait', { tenantId: 'tenant-b' });

      const result = await manager.getActiveChatsForUser('user-1');

      expect(result.activeJobIds.sort()).toEqual([
        'retention-expired-1',
        'run-1',
        'temp-1',
        'wait-1',
      ]);
      expect(result.besideJobIds).toEqual(['parent']);
      expect(result.waitingJobIds).toEqual(['wait-1']);
      expect(result.answering).toEqual({ 'api-chat': ['resp_1'] });

      await expect(manager.getActiveChatsForUser('user-1', 'tenant-a')).resolves.toEqual({
        activeJobIds: ['tenant-a-wait'],
        waitingJobIds: ['tenant-a-wait'],
        answering: {},
      });
      await expect(manager.getActiveChatsForUser('user-1', 'tenant-b')).resolves.toEqual({
        activeJobIds: ['tenant-b-wait'],
        waitingJobIds: ['tenant-b-wait'],
        answering: {},
      });
      await expect(manager.getActiveChatsForUser('user-2')).resolves.toEqual({
        activeJobIds: ['other-user-wait'],
        waitingJobIds: ['other-user-wait'],
        answering: {},
      });
    } finally {
      await manager.destroy();
    }
  });
});
