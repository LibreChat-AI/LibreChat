import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  END,
  START,
  Command,
  interrupt,
  Annotation,
  INTERRUPT,
  StateGraph,
} from '@langchain/langgraph';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  LazyMongoSaver,
  CheckpointTooLargeError,
  CheckpointUnavailableError,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  __resetCheckpointerForTests,
} from '../checkpointer';
import { createCheckpointNamespace } from '../../stream/checkpoints';

const CHECKPOINTS = 'agent_checkpoints';
const WRITES = 'agent_checkpoint_writes';

let server: MongoMemoryServer;
/** How often the approved tool ran. */
let calls: number;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(() => {
  calls = 0;
});
afterEach(async () => {
  jest.restoreAllMocks();
  __resetCheckpointerForTests();
  await mongoose.connection.dropDatabase();
});

const State = Annotation.Root({
  notes: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});

function createSaver(hardLimitBytes?: number): LazyMongoSaver {
  return new LazyMongoSaver({
    client: mongoose.connection.getClient() as unknown as ConstructorParameters<
      typeof LazyMongoSaver
    >[0]['client'],
    dbName: mongoose.connection.db!.databaseName,
    checkpointCollectionName: CHECKPOINTS,
    checkpointWritesCollectionName: WRITES,
    ttl: 3600,
    hardLimitBytes,
  });
}

/** As an agent run: the agent works in a graph of its own, and there it asks. */
function build(saver: LazyMongoSaver, note = 'thought') {
  const agent = new StateGraph(State)
    .addNode('model', () => ({ notes: [note] }))
    .addNode('tools', () => {
      const answer = interrupt('May I?');
      calls++;
      return { notes: [`tool ${answer}`] };
    })
    .addEdge(START, 'model')
    .addEdge('model', 'tools')
    .addEdge('tools', END)
    .compile();
  return new StateGraph(State)
    .addNode('agent', agent)
    .addEdge(START, 'agent')
    .addEdge('agent', END)
    .compile({ checkpointer: saver });
}

const config = (thread = 'conversation') => ({
  configurable: {
    thread_id: thread,
    [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: createCheckpointNamespace('owner', 'tenant'),
  },
  durability: 'exit' as const,
});

/** Loses one write of the graph that is meant, as a database that refuses it does. */
function lose(saver: LazyMongoSaver, method: 'save' | 'saveWrites', nested: boolean) {
  const { repository } = saver;
  const store = repository[method].bind(repository) as (...args: unknown[]) => Promise<void>;
  let lost = 0;
  jest.spyOn(repository, method).mockImplementation(async (...args: unknown[]) => {
    const { checkpointNs } = args[0] as { checkpointNs: string };
    if (lost === 0 && checkpointNs.includes('|') === nested) {
      lost++;
      throw new Error('refused by the database');
    }
    return store(...args);
  });
  return () => lost;
}

const rows = (name: string) => mongoose.connection.db!.collection(name).countDocuments();

/** The paused state of the outer graph, which is all that is checked before a pause is offered. */
async function isOffered(run: ReturnType<typeof build>, at: RunnableConfig): Promise<boolean> {
  const state = await run.getState(at);
  return state.tasks.some((task) => task.interrupts.length > 0);
}

describe('a pause whose state could not be stored', () => {
  it('goes on after the answer when everything is stored', async () => {
    const at = config();
    const paused = await build(createSaver()).invoke({ notes: [] }, at);
    expect(paused).toHaveProperty(INTERRUPT);

    const done = await build(createSaver()).invoke(new Command({ resume: 'yes' }), at);
    expect(done.notes).toEqual(['thought', 'tool yes']);
    expect(calls).toBe(1);
  });

  it.each(['save', 'saveWrites'] as const)(
    'is not offered when a `%s` of the agent is lost',
    async (method) => {
      const at = config();
      const saver = createSaver();
      const lost = lose(saver, method, true);
      const run = build(saver);

      const failure = await run.invoke({ notes: [] }, at).catch((error: unknown) => error);

      expect(lost()).toBe(1);
      expect(failure).toBeInstanceOf(CheckpointUnavailableError);
      expect(failure).toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE' });
      expect((failure as Error).message).not.toContain('refused by the database');
      expect(await isOffered(build(createSaver()), at)).toBe(false);
      expect(calls).toBe(0);
    },
  );

  it('says that the state is too large when that is why', async () => {
    const at = config();
    const failure = await build(createSaver(20_000), 'x'.repeat(30_000))
      .invoke({ notes: [] }, at)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CheckpointTooLargeError);
    expect(await isOffered(build(createSaver()), at)).toBe(false);
  });

  it('fails as before when the outer state is lost', async () => {
    const saver = createSaver();
    lose(saver, 'saveWrites', false);
    await expect(build(saver).invoke({ notes: [] }, config())).rejects.toThrow('refused');
    expect(await rows(WRITES)).toBeGreaterThan(0);
  });

  it('does not hold it against another conversation, or the next try', async () => {
    const at = config();
    const saver = createSaver();
    lose(saver, 'save', true);
    const run = build(saver);
    await expect(run.invoke({ notes: [] }, at)).rejects.toThrow(CheckpointUnavailableError);

    expect(await run.invoke({ notes: [] }, config('another'))).toHaveProperty(INTERRUPT);
    expect(await run.invoke({ notes: [] }, at)).toHaveProperty(INTERRUPT);
    const done = await run.invoke(new Command({ resume: 'yes' }), at);
    expect(done.notes).toContain('tool yes');
    expect(calls).toBe(1);
  });
});
