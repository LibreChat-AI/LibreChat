import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { MemoryAccess } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HumanMessage, AIMessage } from '@langchain/core/messages';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  Command,
  END,
  interrupt,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { AllMethods, IMessage } from '@librechat/data-schemas';
import type { BaseMessage } from '@langchain/core/messages';
import type { TurnContextRequest } from './prepare';
import type { TurnContextPin } from './pin';
import {
  forkAgentEventCheckpoint,
  getAgentCheckpointer,
  __resetCheckpointerForTests,
  LIBRECHAT_CHECKPOINT_MEMORY_KEY,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  LIBRECHAT_CHECKPOINT_OWNER_KEY,
  LIBRECHAT_EVENT_ACTOR_INVOCATION_KEY,
} from '../checkpointer';
import {
  readPausedPin,
  createPauseCheck,
  checkpointMemory,
  createPausedMemoryCleaner,
} from './memories';
import { createCheckpointNamespace, checkpointOwnerNamespacePrefix } from '~/stream/checkpoints';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { prepareTurnContext, storePendingContextAnchor } from './prepare';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { buildToolApprovalPayload } from '../hitl/__fixtures__/approval';
import { prepareResumedTurnContext } from './resume';
import { buildPendingAction } from '../hitl/policy';

const OLD = 'lives in Lisbon';
const NEW = 'lives in Porto';
const MINUTE = 60_000;
const cfg = { type: 'mongo' as const };

let server: MongoMemoryServer;
let methods: AllMethods;
let manager: GenerationJobManagerClass;
let user: string;

const rows = (name: string) => mongoose.connection.collection(name);
const pass = (ms: number) => jest.setSystemTime(Date.now() + ms);
const isPending = async () =>
  (await rows('memoryerasures').countDocuments({ since: { $exists: true } })) > 0;
let cleaned = 0;
/** Waits for the cleaning that a change began. The mark stays for a minute. */
async function settle(): Promise<void> {
  for (let i = 0; i < 500 && cleaned === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(cleaned).toBeGreaterThan(0);
  cleaned = 0;
}
/** Lets the minute pass and the next rounds clean. */
async function cleanLater(): Promise<void> {
  for (let round = 0; round < 5 && (round === 0 || (await isPending())); round++) {
    pass(2 * MINUTE);
    await methods.eraseStoredMemories();
  }
  expect(await isPending()).toBe(false);
}
async function keeps(text: string): Promise<string[]> {
  const found: string[] = [];
  for (const { name } of await mongoose.connection.db!.listCollections().toArray()) {
    for await (const row of rows(name).find({})) {
      const bytes = Object.values(row).map((value) =>
        value instanceof mongoose.mongo.Binary ? Buffer.from(value.value()).toString('utf8') : '',
      );
      if (`${JSON.stringify(row)}${bytes.join('')}`.includes(text)) found.push(name);
    }
  }
  return found;
}
const change = (value: string) =>
  methods.setMemory({ userId: user, key: 'home', value, bundled: true });

const agent = () => ({
  id: 'agent_one',
  provider: 'openAI',
  model: 'gpt-4o',
  instructions: 'Be brief.',
  memory_access: MemoryAccess.read,
});

/** A chat as the two transports drive it: plan, store the message, then the start of the chat. */
function openChat() {
  const conversationId = randomUUID();
  let parentMessageId: string | null = null;
  let previous: string[] | undefined;

  async function plan(messageId: string, opts = {}) {
    const stored = await rows('messages').find({ conversationId }).sort({ createdAt: 1 }).toArray();
    const history = stored.map((row) => ({ ...(row as unknown as IMessage) }));
    const messages = history.some((row) => row.messageId === messageId)
      ? history
      : [...history, { messageId, isCreatedByUser: true }];
    const req: TurnContextRequest = { user: { id: user }, config: {} };
    const memories = methods.getFormattedMemories({ userId: user });
    const context = await prepareTurnContext({
      req,
      opts,
      messages,
      memories,
      conversationId,
      db: methods,
      agent: agent(),
      reusedUserMessage: opts
        ? { id: messageId, ...(messages[messages.length - 1] as Partial<IMessage>) }
        : undefined,
    } as Parameters<typeof prepareTurnContext>[0]);
    const lines = messages.map((message, i) =>
      message.isCreatedByUser ? (context!.ledger.lines(message, i) ?? []).join('\n') : '',
    );
    return { context: context!, req, prompt: [context!.plan.block, ...lines] };
  }

  async function turn(during?: () => Promise<unknown>) {
    pass(5_000);
    const messageId = randomUUID();
    const planned = await plan(messageId);
    const startsOver = previous != null && previous.some((text, i) => text !== planned.prompt[i]);
    previous = planned.prompt;
    const writer = { userId: user };
    const shared = { conversationId, sender: 'User', text: 'Hi' };
    await methods.saveMessage(
      writer,
      {
        ...shared,
        messageId,
        parentMessageId: parentMessageId ?? undefined,
        isCreatedByUser: true,
      },
      { contextUpdates: planned.req.turnContextUpdates?.entries as never },
    );
    await methods.saveConvo(writer, { conversationId, title: 'Chat' } as never);
    await storePendingContextAnchor({
      pending: planned.context.pending,
      userId: user,
      db: methods,
    });
    pass(1_000);
    await during?.();
    pass(1_000);
    parentMessageId = randomUUID();
    await methods.saveMessage(writer, {
      ...shared,
      messageId: parentMessageId,
      isCreatedByUser: false,
    });
    return { startsOver, messageId, text: planned.prompt.join('\n'), ...planned };
  }
  return { conversationId, plan, turn };
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
});
afterAll(async () => {
  jest.useRealTimers();
  __resetCheckpointerForTests();
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  jest.useFakeTimers({
    now: Date.now(),
    doNotFake: [
      'nextTick',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'queueMicrotask',
      'performance',
      'hrtime',
    ],
  });
  for (const { name } of await mongoose.connection.db!.listCollections().toArray()) {
    await rows(name).deleteMany({});
  }
  user = String((await rows('users').insertOne({ email: 'a@b.c' })).insertedId);
  manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: MINUTE }),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
    cleanupOnComplete: false,
  });
  manager.initialize();
  const cleanPaused = createPausedMemoryCleaner(manager);
  cleaned = 0;
  methods = createMethods(mongoose, {
    cleanPausedMemory: async (...person) => {
      await cleanPaused(...person);
      cleaned++;
    },
  });
  manager.setPauseCheck(createPauseCheck(methods));
  await methods.createMemory({ userId: user, key: 'home', value: OLD });
});
afterEach(async () => {
  await manager.destroy();
});

describe('a chat after one of its memories changed', () => {
  it.each([
    ['at once', settle],
    ['later', cleanLater],
  ])('starts over once, when it is cleaned %s', async (_when, clean) => {
    const chat = openChat();
    const first = await chat.turn();
    expect(first.text).toContain(OLD);
    /** The minute of the next person who changes memories often has just begun. */
    if (clean === cleanLater) {
      await change(`${OLD} `);
      await settle();
      await change(OLD);
    }
    const starts = [(await chat.turn(() => change(NEW))).startsOver];
    await clean();
    for (let i = 0; i < 3; i++) {
      const { startsOver, text } = await chat.turn();
      starts.push(startsOver);
      expect(text).toContain(NEW);
      expect(text).not.toContain(OLD);
    }
    expect(starts.slice(1)).toEqual([true, false, false]);
    expect(await keeps(OLD)).toEqual([]);
    await cleanLater();
  });

  it('is not cleaned again and again when every turn changes one', async () => {
    const chat = openChat();
    for (let i = 0; i < 10; i++) await chat.turn(() => change(`city ${i}`));
    await cleanLater();
    await methods.eraseStoredMemories();
    expect(cleaned).toBeGreaterThan(0);
    expect(cleaned).toBeLessThanOrEqual(3);
    expect((await chat.turn()).text).toContain('city 9');
    expect(await keeps('city 8')).toEqual([]);
  });

  it.each([1, -1])('keeps nothing old when clocks differ by %i hours', async (hours) => {
    const chat = openChat();
    pass(hours * 60 * MINUTE);
    await chat.turn();
    pass(-hours * 60 * MINUTE);
    await change(NEW);
    await settle();
    expect(await keeps(OLD)).toEqual([]);
  });

  it('still tells the memories when an answer is made again', async () => {
    const chat = openChat();
    await chat.turn();
    const { messageId } = await chat.turn();
    await change(NEW);
    await settle();
    const again = await chat.plan(messageId, { isRegenerate: true });
    expect(again.prompt.join('\n')).toContain(NEW);
    const edited = await chat.plan(messageId, { isEdited: true });
    expect(edited.prompt.join('\n')).toContain(NEW);
  });
});

describe('a paused run', () => {
  const pauseJob = async (conversationId: string, pin: TurnContextPin) => {
    await manager.createJob(conversationId, user, conversationId);
    const payload = buildToolApprovalPayload([{ name: 'shell', arguments: {}, tool_call_id: 'c' }]);
    await manager.approvals.pause(
      conversationId,
      buildPendingAction(payload, { streamId: conversationId, conversationId }),
      { turnContextPin: pin },
    );
  };
  const pinOf = async (id: string) => (await manager.getJob(id))?.metadata.turnContextPin;
  const resume = async (conversationId: string, pin?: TurnContextPin) =>
    prepareResumedTurnContext({
      req: { user: { id: user } },
      agent: agent(),
      conversationId,
      pin,
      db: methods,
      canUseMemories: async () => true,
    });

  it('reads the memories anew when one of them changed', async () => {
    const chat = openChat();
    const { context } = await chat.turn();
    await pauseJob(chat.conversationId, context.pin);
    expect(JSON.stringify(await pinOf(chat.conversationId))).toContain(OLD);

    await change(NEW);
    await settle();
    const pin = await pinOf(chat.conversationId);
    expect(JSON.stringify(pin)).not.toContain(OLD);
    const resumed = await resume(chat.conversationId, await readPausedPin(methods, pin));
    expect(resumed).toMatchObject({ memoryBlock: '', memoryTexts: [], keepLiveMemory: true });
    expect(JSON.stringify(resumed?.pending)).not.toContain(OLD);
  });

  it('does not bring the old text back when it goes on before the cleaning', async () => {
    const chat = openChat();
    const { context } = await chat.turn();
    const pin: TurnContextPin = { ...context.pin, anchor: undefined };
    await change('a');
    await settle();
    await methods.setConvoContextAnchor({
      user,
      conversationId: chat.conversationId,
      anchor: context.plan.anchor,
    });
    const resumed = await resume(chat.conversationId, await readPausedPin(methods, pin));
    expect(JSON.stringify([resumed?.block, resumed?.memoryTexts])).not.toContain(OLD);
    expect(resumed?.keepLiveMemory).toBe(true);
  });

  it('does not keep it when its pause is stored after the change', async () => {
    const chat = openChat();
    const { context } = await chat.turn(() => change(NEW));
    await settle();
    await pauseJob(chat.conversationId, context.pin);
    expect(JSON.stringify(await pinOf(chat.conversationId))).not.toContain(OLD);
  });
});

describe('the checkpoints of a run', () => {
  /** A chat whose second message told of a memory, so that the line is in the state. */
  async function told() {
    await methods.deleteMemory({ userId: user, key: 'home' });
    await settle();
    const chat = openChat();
    await chat.turn();
    pass(5_000);
    await methods.createMemory({ userId: user, key: 'home', value: OLD });
    const { context, prompt } = await chat.turn();
    const messages = prompt
      .slice(1)
      .map((lines, i) =>
        i % 2 === 0
          ? new HumanMessage(`<context_update>\n${lines}\n</context_update>\nQuestion ${i}`)
          : new AIMessage('Answer'),
      );
    expect(JSON.stringify(messages)).toContain(OLD);
    return { ...chat, pin: context.pin, messages };
  }
  const graph = async (seen: BaseMessage[][]) =>
    new StateGraph(MessagesAnnotation)
      .addNode('ask', ({ messages }) => {
        seen.push(messages);
        interrupt({ type: 'tool_approval' });
        return { messages: [new AIMessage('Done')] };
      })
      .addEdge(START, 'ask')
      .addEdge('ask', END)
      .compile({ checkpointer: (await getAgentCheckpointer(cfg))! });

  it.each([
    ['cleaned', true],
    ['not cleaned yet', false],
  ])('lose the line and let the run go on, %s', async (_when, cleaned) => {
    const { conversationId, messages, pin } = await told();
    const seen: BaseMessage[][] = [];
    const configOf = (kept?: TurnContextPin) => ({
      configurable: {
        thread_id: conversationId,
        [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace,
        [LIBRECHAT_CHECKPOINT_MEMORY_KEY]: checkpointMemory(kept),
      },
      durability: 'exit' as const,
    });
    const namespace = createCheckpointNamespace(user);
    await (await graph(seen)).invoke({ messages }, configOf(pin));
    expect(await keeps(OLD)).toContain('agent_checkpoints');
    pass(5_000);

    await change(NEW);
    if (cleaned) {
      await cleanLater();
      expect(await keeps(OLD)).toEqual([]);
    }

    const kept = await readPausedPin(methods, JSON.parse(JSON.stringify(pin)));
    const result = await (await graph(seen)).invoke(new Command({ resume: true }), configOf(kept));
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen[1])).not.toContain(OLD);
    expect(JSON.stringify(seen[1])).toContain('Question 2');
    expect(result.messages).toHaveLength(messages.length + 1);
    if (!cleaned) await cleanLater();
    expect(await keeps(OLD)).toEqual([]);
  });

  it('lose the line in an agent that waits for its next event', async () => {
    const { conversationId, messages, pin } = await told();
    const owner = checkpointOwnerNamespacePrefix(user);
    const namespace = createCheckpointNamespace(user);
    const reply = async (ns: string, kept?: TurnContextPin, checkpointId?: string) => {
      const actor = new StateGraph(MessagesAnnotation)
        .addNode('reply', () => ({ messages: [new AIMessage('Done')] }))
        .addEdge(START, 'reply')
        .addEdge('reply', END)
        .compile({ checkpointer: (await getAgentCheckpointer(cfg))! });
      const config = {
        configurable: {
          thread_id: conversationId,
          [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: ns,
          [LIBRECHAT_CHECKPOINT_OWNER_KEY]: owner,
          [LIBRECHAT_EVENT_ACTOR_INVOCATION_KEY]: randomUUID(),
          [LIBRECHAT_CHECKPOINT_MEMORY_KEY]: checkpointMemory(kept),
          ...(checkpointId && { checkpoint_id: checkpointId }),
        },
      };
      await actor.invoke(
        { messages: checkpointId ? [new HumanMessage('Next event')] : messages },
        { ...config, durability: 'exit' },
      );
      const head = await actor.getState({
        configurable: { ...config.configurable, checkpoint_id: undefined },
      });
      return {
        threadId: conversationId,
        checkpointNs: ns,
        checkpointId: head.config.configurable!.checkpoint_id as string,
      };
    };
    const first = await reply(namespace, pin);
    /** The next event goes on from a copy, without planning the chat again. */
    const fork = await forkAgentEventCheckpoint(
      first,
      `${namespace}-next`,
      randomUUID(),
      cfg,
      undefined,
      owner,
    );
    await reply(`${namespace}-next`, undefined, fork!.checkpointId);
    const before = (await keeps(OLD)).filter((name) => name === 'agent_checkpoints');
    expect(before.length).toBeGreaterThanOrEqual(3);
    pass(5_000);

    await change(NEW);
    await cleanLater();
    expect(await keeps(OLD)).toEqual([]);
  });
});
