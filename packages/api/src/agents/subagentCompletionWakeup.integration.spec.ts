import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AgentTriggerDeliveryStore } from './triggers/engine';
import type { AgentTriggerFetch } from './triggers/host';
import {
  SUBAGENT_COMPLETION_SOURCE,
  createSubagentCompletionWakeupHandler,
  createSubagentCompletionWakeupResolver,
} from './subagentCompletionWakeup';
import { TERMINAL_PERSISTENCE_TIMEOUT_MS } from '~/stream/internal/timing';
import { createAgentTriggerDeliveryEngine } from './triggers/engine';
import { createAgentTriggerExecutionHost } from './triggers/host';
import { prepareAgentTriggerDelivery } from './triggers/delivery';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let userId: string;
const tenantId = 'tenant-1';
const conversationId = 'parent-conversation';
const anchor = 'parent-response';
const agentId = 'agent_parent_1';
const subagentType = 'researcher';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all(
    ['AgentTriggerDelivery', 'AgentTriggerLaneSequence', 'Conversation', 'Message'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
  userId = new mongoose.Types.ObjectId().toString();
  await mongoose.models.Conversation.create({
    conversationId,
    user: userId,
    tenantId,
    endpoint: 'agents',
    agent_id: agentId,
  });
  await message({ messageId: anchor, parentMessageId: 'parent-request', isCreatedByUser: false });
});

function message(fields: Record<string, unknown>) {
  return mongoose.models.Message.create({
    conversationId,
    user: userId,
    tenantId,
    endpoint: 'agents',
    unfinished: false,
    content: [],
    ...fields,
  });
}

/** A detached child: its started row, and its terminal row once it settles. */
async function child(taskId: string, settled: boolean) {
  const threadId = `thread-${taskId}`;
  await mongoose.models.Conversation.create({
    conversationId: threadId,
    user: userId,
    tenantId,
    endpoint: 'agents',
    subagentThread: {
      rootConversationId: conversationId,
      parentConversationId: conversationId,
      parentMessageId: anchor,
      parentToolCallId: `call-${taskId}`,
      parentAgentId: agentId,
      subagentType,
      subagentKind: 'agent',
      depth: 1,
    },
  });
  const task = (status: string) => ({
    attemptKey: `attempt-${taskId}`,
    parentRunId: anchor,
    status,
  });
  await mongoose.models.Message.create({
    messageId: `${taskId}:user`,
    conversationId: threadId,
    user: userId,
    tenantId,
    isCreatedByUser: true,
    sender: 'User',
    text: `work on ${taskId}`,
    subagentTask: task('running'),
  });
  if (settled) {
    await mongoose.models.Message.create({
      messageId: `${taskId}:assistant`,
      conversationId: threadId,
      parentMessageId: `${taskId}:user`,
      user: userId,
      tenantId,
      isCreatedByUser: false,
      sender: subagentType,
      text: `result of ${taskId}`,
      subagentTask: task('completed'),
    });
  }
  return { taskId, threadId };
}

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Real queue, engine, execution host and resolver. Only the chat route is
 * stood in for: it enforces the generation admission fence the way the job
 * store does, appends the wake-up turn while its generation runs, and finishes
 * the generation at once.
 *
 * `overlap` makes the second delivery read the parent as idle, and then its messages
 * when the first one's turn has saved its user message but not its answer.
 */
function harness({ race = false, overlap = false } = {}) {
  let time = Date.now();
  const arrivals: Array<() => void> = [];
  let epoch = 0;
  let running = false;
  const bothReading = signal();
  const userMessageSaved = signal();
  const halfTurnRead = signal();
  let reads = 0;
  const getMessages: typeof methods.getMessages = async (...args) => {
    if (!overlap || args[0].conversationId !== conversationId) {
      return methods.getMessages(...args);
    }
    const read = ++reads;
    if (read === 1) {
      await bothReading.promise;
    }
    if (read !== 2) {
      return methods.getMessages(...args);
    }
    bothReading.resolve();
    await userMessageSaved.promise;
    const rows = await methods.getMessages(...args);
    halfTurnRead.resolve();
    return rows;
  };
  const admitted: Array<{ parentMessageId: string; taskId: string }> = [];
  const rejected: string[] = [];
  const fetch: AgentTriggerFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      text: string;
      parentMessageId: string;
      expectedPredecessorCreatedAt?: number;
    };
    const taskId = /"background_task_id":"([^"]+)"/.exec(body.text)?.[1] ?? 'unknown';
    /** Holds the first two admissions until both arrive, so both were prepared
     * against the same branch tip and epoch before either generation starts. */
    if (race && arrivals.length < 2) {
      await new Promise<void>((resolve) => {
        arrivals.push(resolve);
        if (arrivals.length === 2) arrivals.forEach((release) => release());
        setTimeout(resolve, 2_000);
      });
    }
    if (body.expectedPredecessorCreatedAt !== epoch) {
      rejected.push(taskId);
      return Response.json(
        { code: 'GENERATION_PREDECESSOR_MISMATCH', error: 'predecessor changed' },
        { status: 409 },
      );
    }
    epoch += 1;
    running = true;
    admitted.push({ parentMessageId: body.parentMessageId, taskId });
    await message({
      messageId: `wake-${taskId}`,
      parentMessageId: body.parentMessageId,
      isCreatedByUser: true,
    });
    if (overlap && admitted.length === 1) {
      userMessageSaved.resolve();
      await halfTurnRead.promise;
    }
    await message({
      messageId: `reply-${taskId}`,
      parentMessageId: `wake-${taskId}`,
      isCreatedByUser: false,
    });
    running = false;
    return Response.json({
      status: 'started',
      streamId: conversationId,
      conversationId,
      generationCreatedAt: epoch,
    });
  };
  const host = createAgentTriggerExecutionHost({
    prepareContinue: createSubagentCompletionWakeupResolver({
      methods: { ...methods, getMessages },
      getGenerationJob: async () => (running ? { createdAt: epoch, status: 'running' } : null),
      getGenerationEpoch: async () => epoch,
      now: () => time,
    }),
    fetch,
    mintToken: () => 'test',
    getBaseUrl: () => 'http://localhost',
  });
  const store: AgentTriggerDeliveryStore = {
    claimNext: methods.claimNextAgentTriggerDelivery,
    findEarlierUnsettled: methods.findEarlierAgentTriggerDelivery,
    /** Subagent completions are never coalesced, so no delivery here leads a batch. */
    getBatch: async () => [],
    release: methods.releaseAgentTriggerDelivery,
    beginAttempt: methods.beginAgentTriggerDeliveryAttempt,
    defer: methods.deferAgentTriggerDeliveryAttempt,
    complete: (input) => methods.completeAgentTriggerDelivery(input),
    retry: methods.retryAgentTriggerDelivery,
    dead: (input) => methods.deadLetterAgentTriggerDelivery(input),
  };
  const engine = createAgentTriggerDeliveryEngine(
    { store, dispatch: host.dispatch, now: () => new Date(time) },
    { concurrency: 4 },
  );
  const notify = createSubagentCompletionWakeupHandler(async (envelope, options) =>
    methods.enqueueAgentTriggerDelivery(prepareAgentTriggerDelivery(envelope, options)),
  );
  const register = ({ taskId, threadId }: { taskId: string; threadId: string }) =>
    notify({
      userId,
      tenantId,
      parentConversationId: conversationId,
      parentMessageId: anchor,
      parentAgentId: agentId,
      taskId,
      threadId,
      subagentType,
      createdAt: Date.now(),
    });
  /** Each pass moves past every retry and readiness backoff the last one set. */
  const drain = async (passes: number, step = 10 * 60_000) => {
    for (let i = 0; i < passes; i++) {
      time += step;
      await engine.runTick();
    }
  };
  return { admitted, rejected, register, drain, now: () => new Date(time) };
}

async function deliveryStatus(taskId: string) {
  const row = await mongoose.models.AgentTriggerDelivery.findOne({ 'envelope.event.id': taskId })
    .select('status')
    .lean<{ status: string }>();
  return row?.status;
}

describe('subagent completion wake-up lanes', () => {
  it('delivers a first-turn result after the parent response becomes durable', async () => {
    await mongoose.models.Message.deleteOne({ conversationId, messageId: anchor });
    await message({ messageId: 'parent-request', isCreatedByUser: true });
    const { admitted, register, drain, now } = harness();
    const task = await child('fast-child', true);
    await register(task);

    await drain(1);

    const delivery = await mongoose.models.AgentTriggerDelivery.findOne({
      'envelope.event.id': task.taskId,
    }).select('status attempts completionSettleUntil');
    expect(delivery?.toObject()).toMatchObject({
      status: 'pending',
      attempts: 0,
      completionSettleUntil: new Date(now().getTime() + TERMINAL_PERSISTENCE_TIMEOUT_MS),
    });
    expect(admitted).toEqual([]);
    const terminal = await mongoose.models.Message.findOne({
      conversationId: task.threadId,
      messageId: `${task.taskId}:assistant`,
    }).select('+subagentTask');
    expect(terminal?.subagentTask).toMatchObject({ status: 'completed' });
    expect(terminal?.subagentTask?.resultClaim).toBeUndefined();

    await message({ messageId: anchor, parentMessageId: 'parent-request', isCreatedByUser: false });
    await expect(
      methods.expediteAgentTriggerDeliveries({
        user: userId,
        conversationId,
        sourceIds: [SUBAGENT_COMPLETION_SOURCE],
        now: now(),
      }),
    ).resolves.toMatchObject({ expedited: 1 });
    await drain(1, 1);

    expect(admitted).toEqual([{ parentMessageId: anchor, taskId: task.taskId }]);
    expect(await deliveryStatus(task.taskId)).toBe('succeeded');
  });

  it('expires a missing parent response without taking the result from manual polling', async () => {
    await mongoose.models.Message.deleteOne({ conversationId, messageId: anchor });
    const { admitted, register, drain } = harness();
    const task = await child('missing-parent', true);
    await register(task);

    await drain(1);
    expect(await deliveryStatus(task.taskId)).toBe('pending');
    await drain(1, TERMINAL_PERSISTENCE_TIMEOUT_MS);

    expect(await deliveryStatus(task.taskId)).toBe('dead');
    expect(admitted).toEqual([]);
    await expect(
      methods.claimSubagentTaskResult({
        userId,
        conversationId: task.threadId,
        taskId: task.taskId,
        kind: 'manual',
        claimId: 'manual-poll',
      }),
    ).resolves.toMatchObject({ status: 'acquired' });
  });

  it('delivers settled siblings while an earlier child is still running', async () => {
    const { admitted, register, drain } = harness();
    const stuck = await child('task-a', false);
    const ready = [await child('task-b', true), await child('task-c', true)];
    for (const task of [stuck, ...ready]) {
      await expect(register(task)).resolves.toBe(true);
    }

    await drain(3);

    expect(admitted.map(({ taskId }) => taskId).sort()).toEqual(['task-b', 'task-c']);
    expect(await deliveryStatus('task-b')).toBe('succeeded');
    expect(await deliveryStatus('task-c')).toBe('succeeded');
    expect(await deliveryStatus('task-a')).toBe('pending');
  });

  it('chains concurrently ready siblings onto one linear parent branch', async () => {
    const { admitted, rejected, register, drain } = harness({ race: true });
    const tasks = [await child('task-b', true), await child('task-c', true)];
    for (const task of tasks) {
      await register(task);
    }

    await drain(4);

    /** Both were claimed together; the admission fence let one in and sent the
     * other back to re-read the branch, so it extends the first reply. */
    expect(rejected).toHaveLength(1);
    expect(admitted).toHaveLength(2);
    const [first, second] = admitted;
    expect(first.parentMessageId).toBe(anchor);
    expect(second.parentMessageId).toBe(`reply-${first.taskId}`);
    const children = await mongoose.models.Message.countDocuments({
      conversationId,
      parentMessageId: anchor,
    });
    expect(children).toBe(1);
  });

  it('delivers a sibling that read the branch in the middle of the turn before it', async () => {
    const { admitted, register, drain } = harness({ overlap: true });
    const tasks = [await child('task-b', true), await child('task-c', true)];
    for (const task of tasks) {
      await register(task);
    }

    await drain(4);

    expect(admitted.map(({ taskId }) => taskId).sort()).toEqual(['task-b', 'task-c']);
    const [first, second] = admitted;
    expect(first.parentMessageId).toBe(anchor);
    expect(second.parentMessageId).toBe(`reply-${first.taskId}`);
    expect(await deliveryStatus('task-b')).toBe('succeeded');
    expect(await deliveryStatus('task-c')).toBe('succeeded');
  });

  it('delivers the earlier child once it settles, after the siblings that overtook it', async () => {
    const { admitted, register, drain } = harness();
    const stuck = await child('task-a', false);
    const ready = await child('task-b', true);
    await register(stuck);
    await register(ready);
    await drain(2);
    expect(admitted.map(({ taskId }) => taskId)).toEqual(['task-b']);

    await message({
      messageId: 'task-a:assistant',
      conversationId: stuck.threadId,
      parentMessageId: 'task-a:user',
      isCreatedByUser: false,
      sender: subagentType,
      text: 'result of task-a',
      subagentTask: { attemptKey: 'attempt-task-a', parentRunId: anchor, status: 'completed' },
    });
    await drain(2);

    expect(admitted).toEqual([
      { taskId: 'task-b', parentMessageId: anchor },
      { taskId: 'task-a', parentMessageId: 'reply-task-b' },
    ]);
    expect(await deliveryStatus('task-a')).toBe('succeeded');
  });
});
