import { randomUUID } from 'node:crypto';
import type { RedisTestClient } from '~/stream/__tests__/helpers/redis';
import type { AgentExecutionEnrollmentParams } from './lifecycle';
import { clearRedisTestPrefix, createRedisTestClient } from '~/stream/__tests__/helpers/redis';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { GenerationJobManagerClass } from '~/stream';
import { enrollAgentExecution } from './lifecycle';

/** Heartbeats and cleanups run once a minute; here that minute is a fifth of a second. */
const MINUTE_MS = 60_000;
const TICK_MS = 200;
/** How long a run may stay silent before it counts as stale. */
const WINDOW_S = 2;

const prefix = `remote-liveness:${randomUUID()}:`;
const managers: GenerationJobManagerClass[] = [];
const subscribers: RedisTestClient[] = [];
const timers: NodeJS.Timeout[] = [];
let redis: RedisTestClient;

/** A server: its own manager, store and subscriber on the shared Redis. */
function server(): GenerationJobManagerClass {
  const subscriber = createRedisTestClient(prefix);
  subscribers.push(subscriber);
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new RedisJobStore(redis, { runningTtl: WINDOW_S }),
    eventTransport: new RedisEventTransport(redis, subscriber),
    isRedis: true,
    cleanupOnComplete: false,
  });
  manager.initialize();
  managers.push(manager);
  return manager;
}

function run(protocol: AgentExecutionEnrollmentParams['protocol']): AgentExecutionEnrollmentParams {
  return {
    runId: randomUUID(),
    userId: 'user-1',
    conversationId: randomUUID(),
    agentId: 'agent-1',
    protocol,
    isPrincipalActive: async () => true,
  };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const jobKey = (runId: string) => `stream:{${runId}}:job`;

beforeAll(async () => {
  redis = createRedisTestClient(prefix);
  await redis.ping();
});

beforeEach(() => {
  const start = global.setInterval;
  jest.spyOn(global, 'setInterval').mockImplementation((callback, ms, ...args) => {
    const timer = start(callback, ms === MINUTE_MS ? TICK_MS : ms, ...args);
    timers.push(timer);
    return timer;
  });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.destroy()));
  for (const subscriber of subscribers.splice(0)) subscriber.disconnect();
  jest.restoreAllMocks();
  timers.length = 0;
  await clearRedisTestPrefix(redis, prefix);
});

afterAll(async () => {
  await redis.quit();
});

describe('liveness of remote runs on Redis', () => {
  it('keeps silent runs past the stale window while their server works, then completes them', async () => {
    const other = server();
    const owner = server();
    const executions = await Promise.all(
      [run('chat.completions'), run('responses')].map((params) =>
        enrollAgentExecution(params, { manager: owner }),
      ),
    );
    await Promise.all(executions.map((execution) => execution.beginProviderExecution()));
    /** As if the keys were about to expire: only a heartbeat can keep them. */
    await Promise.all(executions.map(({ runId }) => redis.expire(jobKey(runId), WINDOW_S)));

    await wait(3 * WINDOW_S * 1000);

    for (const execution of executions) {
      expect(execution.signal.aborted).toBe(false);
      expect(await other.getJob(execution.runId)).toMatchObject({ status: 'running' });
      await expect(execution.settle()).resolves.toEqual({});
      expect(await other.getJob(execution.runId)).toMatchObject({
        status: 'complete',
        metadata: { providerDrained: true },
      });
    }
  }, 20_000);

  it('cleans up a run whose server stopped, once the window has passed', async () => {
    const other = server();
    const shared = timers.length;
    const owner = server();
    const execution = await enrollAgentExecution(run('responses'), { manager: owner });
    await execution.beginProviderExecution();
    await wait(1.5 * WINDOW_S * 1000);
    expect(await other.getJob(execution.runId)).toMatchObject({ status: 'running' });

    /** The process is gone: no heartbeat, no cleanup, and nothing settles the run. */
    for (const timer of timers.slice(shared)) clearInterval(timer);
    await wait(0.5 * WINDOW_S * 1000);
    expect(await other.getJob(execution.runId)).toMatchObject({ status: 'running' });
    await wait(WINDOW_S * 1000);

    expect(await other.getJob(execution.runId)).toBeUndefined();
    expect(await redis.exists(jobKey(execution.runId))).toBe(0);
    expect(await redis.sismember('stream:running', execution.runId)).toBe(0);
    await expect(other.getActiveJobIdsForUser('user-1')).resolves.toEqual([]);
  }, 20_000);
});
