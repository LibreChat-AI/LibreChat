import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { MemorySaver } from '@langchain/langgraph';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Run,
  Providers,
  GraphEvents,
  FakeChatModel,
  createContentAggregator,
} from '@librechat/agents';
import type { EventHandler } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { Redis, Cluster } from 'ioredis';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type * as t from '~/types';
import {
  ioredisClient as staticRedisClient,
  keyvRedisClient as staticKeyvClient,
  keyvRedisClientReady,
} from '~/cache/redisClients';
import { createContentIndexOffsetHandlers, hydrateResumeRunSteps } from '~/agents/hitl/resume';
import { buildHITLRunWiring, buildToolApprovalExecutionConfig } from '~/agents/hitl/runtime';

logger.silent = true;

type Aggregator = ReturnType<typeof createContentAggregator>;
type AggregatedEvent = Parameters<Aggregator['aggregateContent']>[0];
type ResumeState = NonNullable<Awaited<ReturnType<GenerationJobManagerClass['getResumeState']>>>;

/** What a server knows of the content at a resume: its own array, or what it rebuilt from Redis. */
type Source = 'held' | 'rebuilt' | 'rebuilt by an older server';

const LAST = 3;
const callId = (approval: number): string => `call-${approval}`;

/** The rendered parts in order, without the empty slots. */
const shown = (parts: Aggregator['contentParts']): unknown[] =>
  parts
    .filter((part) => part != null)
    .map((part) => ('tool_call' in part ? part.tool_call?.id : 'text' in part && part.text));

/**
 * One turn with three approvals, driven by the real SDK run. The model answers the prompt with a
 * tool call and no text, which leaves the first slot of the content empty.
 *
 * Run with: USE_REDIS=true npx jest resumeSlots
 */
describe('Content indexes across approvals (real Redis)', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let ioredisClient: Redis | Cluster | null = null;
  let dynamicKeyvClient: unknown = null;
  let dynamicKeyvReady: Promise<unknown> | null = null;
  const managers: GenerationJobManagerClass[] = [];
  const testPrefix = 'ResumeSlots-Test';

  beforeAll(async () => {
    originalEnv = { ...process.env };
    process.env.USE_REDIS = process.env.USE_REDIS ?? 'true';
    process.env.REDIS_URI = process.env.REDIS_URI ?? 'redis://127.0.0.1:6379';
    process.env.REDIS_KEY_PREFIX = testPrefix;
    jest.resetModules();
    const redisModule = await import('~/cache/redisClients');
    ioredisClient = redisModule.ioredisClient;
    dynamicKeyvClient = redisModule.keyvRedisClient;
    dynamicKeyvReady = redisModule.keyvRedisClientReady;
  });

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.destroy()));
    const keys = await ioredisClient!.keys(`${testPrefix}*`);
    const streamKeys = await ioredisClient!.keys('stream:*');
    await Promise.all([...keys, ...streamKeys].map((key) => ioredisClient!.del(key)));
  });

  afterAll(async () => {
    for (const ready of [keyvRedisClientReady, dynamicKeyvReady]) {
      await ready?.catch(() => {});
    }
    for (const client of [ioredisClient, staticRedisClient, staticKeyvClient, dynamicKeyvClient]) {
      try {
        await (client as { disconnect: () => void | Promise<void> } | null)?.disconnect();
      } catch {
        /* ignore */
      }
    }
    process.env = originalEnv;
  });

  /** A server process of its own: it holds nothing of a run that another one started. */
  async function server(): Promise<GenerationJobManagerClass> {
    const { GenerationJobManagerClass } = await import('~/stream/GenerationJobManager');
    const { createStreamServices } = await import('~/stream/createStreamServices');
    const manager = new GenerationJobManagerClass();
    manager.configure(createStreamServices({ useRedis: true, redisClient: ioredisClient! }));
    manager.initialize();
    managers.push(manager);
    return manager;
  }

  async function turn(sources: Source[]) {
    const host = await server();
    const other = await server();
    const streamId = `slots-${Date.now()}`;
    const { createdAt } = await host.createJob(streamId, 'user-1');
    /** A page that stays open for the whole turn. It draws each event at the index it carries. */
    const page = createContentAggregator();
    const checkpointer = new MemorySaver();
    const wiring = buildHITLRunWiring({ enabled: true, mode: 'bypass', ask: ['guarded'] })!;
    const config = {
      configurable: { thread_id: streamId, ...buildToolApprovalExecutionConfig('response', 1) },
      streamMode: 'values' as const,
      version: 'v2' as const,
    };
    const guarded = new DynamicStructuredTool({
      name: 'guarded',
      description: 'Needs an approval',
      schema: z.object({}),
      func: async () => 'ok',
    });
    const llmConfig = {
      provider: Providers.OPENAI,
      model: 'test-model',
      apiKey: 'test-placeholder',
      streaming: true,
    } as const;

    let live = createContentAggregator();
    const segment = async (approval: number, state?: ResumeState): Promise<void> => {
      const seed = state?.aggregatedContent ?? [];
      const current = createContentAggregator();
      live = current;
      current.contentParts.push(...(seed as Aggregator['contentParts']));
      host.setContentParts(
        streamId,
        current.contentParts as Agents.MessageContentComplex[],
        createdAt,
      );
      const handler: EventHandler = {
        handle: async (event, data) => {
          const emitted = { event, data } as unknown as AggregatedEvent;
          current.aggregateContent(emitted);
          page.aggregateContent(structuredClone(emitted));
          await host.emitChunk(streamId, emitted as unknown as t.ServerSentEvent);
        },
      };
      const run = await Run.create({
        runId: 'response',
        graphConfig: {
          type: 'standard',
          llmConfig,
          agents: [
            {
              agentId: 'agent',
              provider: Providers.OPENAI,
              clientOptions: llmConfig,
              tools: [guarded],
            },
          ],
          compileOptions: { checkpointer },
        },
        returnContent: true,
        tokenCounter: (text) => String(text ?? '').length,
        indexTokenCountMap: {},
        humanInTheLoop: wiring.humanInTheLoop,
        hooks: wiring.hooks,
        customHandlers: createContentIndexOffsetHandlers(
          {
            [GraphEvents.ON_RUN_STEP]: handler,
            [GraphEvents.ON_RUN_STEP_DELTA]: handler,
            [GraphEvents.ON_RUN_STEP_COMPLETED]: handler,
            [GraphEvents.ON_MESSAGE_DELTA]: handler,
          },
          seed as Parameters<typeof createContentIndexOffsetHandlers>[1],
        ),
      });
      const next = approval + 1;
      run.Graph!.overrideModel = new FakeChatModel({
        responses: [approval === 0 ? '' : `text-${approval}`],
        toolCalls:
          approval === LAST
            ? []
            : [{ name: 'guarded', args: {}, id: callId(next), type: 'tool_call' }],
      });
      hydrateResumeRunSteps(
        (state?.runSteps ?? []) as unknown as Parameters<typeof hydrateResumeRunSteps>[0],
        current.stepMap,
        run.Graph,
        seed as Parameters<typeof hydrateResumeRunSteps>[3],
      );
      if (state == null) {
        await run.processStream({ messages: [new HumanMessage('Go')] }, config);
      } else {
        await run.resume({ [callId(approval)]: { type: 'approve' } }, config);
      }
      expect(run.getInterrupt() == null).toBe(approval === LAST);
    };

    await segment(0);
    for (const [index, source] of sources.entries()) {
      const state = await (source === 'held' ? host : other).getResumeState(streamId, createdAt, {
        keepSlots: source !== 'rebuilt by an older server',
      });
      await segment(index + 1, state!);
    }
    const reloaded = await other.getResumeState(streamId, createdAt);
    return {
      live: live.contentParts,
      page: page.contentParts,
      reloaded: reloaded!.aggregatedContent as Aggregator['contentParts'],
    };
  }

  const EXPECTED = ['call-1', 'text-1', 'call-2', 'text-2', 'call-3', 'text-3'];

  it.each<Source[]>([
    ['held', 'held', 'rebuilt'],
    ['held', 'rebuilt', 'held'],
    ['rebuilt', 'held', 'rebuilt'],
    ['rebuilt', 'rebuilt', 'rebuilt'],
  ])(
    'gives new parts the same indexes with content %s, %s, %s',
    async (...sources) => {
      const held = await turn(['held', 'held', 'held']);
      const seen = await turn(sources);

      expect(shown(seen.page)).toEqual(EXPECTED);
      expect(Object.keys(seen.page)).toEqual(Object.keys(held.page));
      expect(shown(seen.live)).toEqual(EXPECTED);
      expect(shown(seen.reloaded)).toEqual(EXPECTED);
      /** A page that loads the turn anew still gets it without empty slots. */
      expect(seen.reloaded).toHaveLength(EXPECTED.length);
    },
    30_000,
  );

  it.each<Source[]>([
    ['rebuilt by an older server', 'rebuilt', 'rebuilt'],
    ['held', 'rebuilt by an older server', 'rebuilt'],
    ['rebuilt by an older server', 'rebuilt by an older server', 'rebuilt'],
  ])(
    'loses nothing after a resume by an older server: %s, %s, %s',
    async (...sources) => {
      const seen = await turn(sources);

      expect(shown(seen.page)).toEqual(EXPECTED);
      expect(shown(seen.reloaded)).toEqual(EXPECTED);
    },
    30_000,
  );
});
