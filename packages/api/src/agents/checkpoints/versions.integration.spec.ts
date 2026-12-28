import { z } from 'zod';
import mongoose from 'mongoose';
import { join } from 'node:path';
import { Binary } from 'mongodb';
import { readFileSync } from 'node:fs';
import { tool } from '@langchain/core/tools';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import { askUserQuestion, FakeChatModel, HookRegistry, Providers, Run } from '@librechat/agents';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AgentInputs, IState } from '@librechat/agents';
import type { Document } from 'mongodb';
import { LazyMongoSaver } from '../checkpointer';

const CHECKPOINTS = 'agent_checkpoints';
const WRITES = 'agent_checkpoint_writes';
const TTL_SECONDS = 3600;
const thread = 'paused-thread';

type Rows = { checkpoints: Document[]; writes: Document[] };
type SavedInterrupt = { id: string };

let server: MongoMemoryServer;
beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const rowsOf = (name: string) => mongoose.connection.db!.collection(name);
const parse = (value: Binary) => JSON.parse(Buffer.from(value.value()).toString('utf8'));
const config = () => ({
  configurable: { thread_id: thread, user_id: 'user' },
  version: 'v2' as const,
  streamMode: 'values',
});

/** `left` and `right` ask once; every other agent answers at once with its own name. */
class ScriptedModel extends FakeChatModel {
  private readonly agents = new Map<string, string>();
  constructor(private readonly calls: string[]) {
    super({ responses: ['unused'] });
    const capture = BaseCallbackHandler.fromMethods({
      handleChatModelStart: (_model, _messages, runId, _parent, _extra, _tags, metadata) => {
        this.agents.set(runId, String(metadata?.activeAgentId));
      },
    });
    capture.awaitHandlers = true;
    this.callbacks = [capture];
  }

  async *_streamResponseChunks(
    messages: BaseMessage[],
    _options: unknown,
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const agentId = this.agents.get(runManager?.runId ?? '') ?? 'unknown';
    this.calls.push(agentId);
    const name = `ask_${agentId}`;
    const asks =
      ['left', 'right'].includes(agentId) &&
      !messages.some((message) => message.getType() === 'tool' && message.name === name);
    const text = asks ? '' : `${agentId} complete`;
    yield new ChatGenerationChunk({
      text,
      message: new AIMessageChunk({
        content: text,
        ...(asks && {
          tool_call_chunks: [{ id: `${agentId}-call`, name, args: '{}', index: 0 }],
        }),
      }),
    });
  }
}

const createSaver = () =>
  new LazyMongoSaver({
    client: mongoose.connection.getClient() as unknown as ConstructorParameters<
      typeof LazyMongoSaver
    >[0]['client'],
    dbName: mongoose.connection.db!.databaseName,
    checkpointCollectionName: CHECKPOINTS,
    checkpointWritesCollectionName: WRITES,
    ttl: TTL_SECONDS,
  });

/** Three parallel agents, two of which wait for an answer. Every run gets its own saver. */
function harness() {
  const calls: string[] = [];
  const answers: unknown[] = [];
  const agent = (agentId: string): AgentInputs => ({
    agentId,
    provider: Providers.OPENAI,
    clientOptions: { modelName: agentId, apiKey: 'unused' },
    instructions: agentId,
    ...(['left', 'right'].includes(agentId) && {
      graphTools: [
        tool(
          async () => {
            const answer = askUserQuestion({ question: `${agentId}?` });
            answers.push(answer);
            return `${agentId} heard it`;
          },
          { name: `ask_${agentId}`, description: 'Ask', schema: z.object({}) },
        ),
      ],
    }),
  });
  const build = async () => {
    const run = await Run.create<IState>({
      runId: `run-${Math.random()}`,
      humanInTheLoop: { enabled: true },
      skipCleanup: true,
      returnContent: true,
      graphConfig: {
        type: 'multi-agent',
        entryAgentId: 'entry',
        compileOptions: { checkpointer: createSaver() },
        agents: ['entry', 'quick', 'left', 'right', 'result'].map(agent),
        edges: [
          { from: 'entry', to: ['quick', 'left', 'right'], edgeType: 'direct' },
          { from: ['quick', 'left', 'right'], to: 'result', edgeType: 'direct' },
        ],
      },
    });
    run.Graph!.overrideModel = new ScriptedModel(calls) as never;
    return run;
  };
  const pause = async () => {
    const run = await build();
    await run.processStream({ messages: [new HumanMessage('Hi')] }, config());
    return pendingIds(run);
  };
  const answer = async (id: string, text: string) => {
    const run = await build();
    await run.resume({ [id]: { answer: text } }, config());
    return pendingIds(run);
  };
  return { calls, answers, pause, answer };
}

const pendingIds = (run: Run<IState>): string[] =>
  (run.getInterrupt()?.pendingInterrupts ?? []).map(({ interruptId }) => interruptId as string);

/** Rows as they were stored, with the serialized values kept as text. */
async function store(file: string): Promise<string[]> {
  const rows = JSON.parse(readFileSync(join(__dirname, 'fixtures', file), 'utf8')) as Rows;
  const binary = (row: Document, names: string[]) => ({
    ...row,
    ...Object.fromEntries(names.map((name) => [name, new Binary(Buffer.from(row[name], 'utf8'))])),
    upserted_at: new Date(),
  });
  await rowsOf(CHECKPOINTS).insertMany(
    rows.checkpoints.map((row) => binary(row, ['checkpoint', 'metadata'])),
  );
  await rowsOf(WRITES).insertMany(rows.writes.map((row) => binary(row, ['value'])));
  const root = rows.writes.filter((row) => row.checkpoint_ns === '');
  /** An answered agent keeps its old question next to its result. */
  const finished = new Set(
    root.filter((row) => row.channel === 'messages').map((row) => row.task_id),
  );
  return root
    .filter((row) => row.channel === '__interrupt__' && !finished.has(row.task_id))
    .flatMap((row) => JSON.parse(row.value) as SavedInterrupt | SavedInterrupt[])
    .map(({ id }) => id);
}

/** Each file was written through this saver by the version in its name. */
test.each([
  { file: 'paused-langgraph-1.4.8.json', open: 2 },
  { file: 'paused-langgraph-1.7.10.json', open: 2 },
  { file: 'paused-langgraph-1.7.10-answered.json', open: 1 },
])('continues a pause that is stored in $file', async ({ file, open }) => {
  const h = harness();
  let ids = await store(file);
  for (let left = open; left > 0; left--) {
    expect(ids).toHaveLength(left);
    ids = await h.answer(ids[0], `answer ${left}`);
  }
  expect(ids).toEqual([]);
  expect(h.answers).toHaveLength(open);
  expect(h.calls).toHaveLength(open + 1);
  expect(h.calls[open]).toBe('result');
});

test('a pause is saved in the form that LangGraph 1.4 can read', async () => {
  const h = harness();
  expect(await h.pause()).toHaveLength(2);
  const checkpoints = await rowsOf(CHECKPOINTS).find().toArray();
  expect(checkpoints.length).toBeGreaterThan(0);
  for (const { checkpoint } of checkpoints) {
    const tasks = parse(checkpoint).channel_values.__pregel_tasks;
    expect(tasks ?? [[], []]).toEqual([expect.any(Array), expect.any(Array)]);
  }
  const interrupts = await rowsOf(WRITES).find({ channel: '__interrupt__' }).toArray();
  expect(interrupts.length).toBeGreaterThan(0);
  for (const { value } of interrupts) {
    expect(parse(value)).toMatchObject({ id: expect.any(String) });
  }
});

/** Moves every stored row into the past and deletes what the TTL index would delete. */
async function wait(seconds: number): Promise<void> {
  for (const name of [CHECKPOINTS, WRITES]) {
    await rowsOf(name).updateMany({}, [
      { $set: { upserted_at: { $subtract: ['$upserted_at', seconds * 1000] } } },
    ]);
    await rowsOf(name).deleteMany({
      upserted_at: { $lt: new Date(Date.now() - TTL_SECONDS * 1000) },
    });
  }
}

test.each([
  { name: 'at once', seconds: 0 },
  { name: 'shortly before its own deadline', seconds: TTL_SECONDS - 60 },
])('takes each parallel answer $name and repeats no finished agent', async ({ seconds }) => {
  const h = harness();
  const [first] = await h.pause();
  await wait(seconds);
  const [second] = await h.answer(first, 'first');
  await wait(seconds);
  expect(await h.answer(second, 'second')).toEqual([]);
  expect(h.answers).toEqual([{ answer: 'first' }, { answer: 'second' }]);
  const once = ['entry', 'quick', 'result'];
  expect([...h.calls].sort()).toEqual([...once, 'left', 'left', 'right', 'right'].sort());
});

/** The SDK watches the saver of a run through a proxy, and a stop ends the event loop early. */
test('a run that a hook stops ends normally and keeps the saver intact', async () => {
  const calls: string[] = [];
  const work = jest.fn(async () => 'done');
  const hooks = new HookRegistry();
  hooks.register('PostToolUse', {
    hooks: [async () => ({ preventContinuation: true, stopReason: 'enough' })],
  });
  const saver = createSaver();
  const put = jest.spyOn(saver, 'put');
  const run = await Run.create<IState>({
    runId: 'stopped',
    hooks,
    humanInTheLoop: { enabled: true },
    skipCleanup: true,
    returnContent: true,
    graphConfig: {
      type: 'standard',
      compileOptions: { checkpointer: saver },
      agents: [
        {
          agentId: 'left',
          provider: Providers.OPENAI,
          clientOptions: { modelName: 'left', apiKey: 'unused' },
          instructions: 'left',
          graphTools: [tool(work, { name: 'ask_left', description: 'Work', schema: z.object({}) })],
        },
      ],
    },
  });
  run.Graph!.overrideModel = new ScriptedModel(calls) as never;
  await run.processStream({ messages: [new HumanMessage('Hi')] }, config());
  expect(run.getHaltReason()).toBe('enough');
  expect(work).toHaveBeenCalledTimes(1);
  expect(calls).toEqual(['left']);
  expect(put).toHaveBeenCalled();
  await Promise.all(put.mock.results.map(({ value }) => value));

  const compiled = (run as unknown as { graphRunnable: { checkpointer: unknown } }).graphRunnable;
  expect(compiled.checkpointer).toBeInstanceOf(LazyMongoSaver);

  /** The same thread takes the next turn. */
  expect(await harness().pause()).toHaveLength(2);
});
