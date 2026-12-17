import { Redis } from 'ioredis';
import type { Document } from 'mongodb';
import type { Route } from './remote.mts';
import type { Json } from './json.mts';
import { ask, over, received, Remote, ROUTES } from './remote.mts';
import { Case, Harness } from './harness.mts';
import { REDIS_URI } from './server.mts';
import { text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Counts the MongoDB operations and Redis commands of one agent run on each API route and in chat.
 *
 *   node e2e/golden/count.mts [runs] [part of a case name] [--exhibits]
 *
 * `--exhibits` turns the artifact library on, and the agents of the chat cases may save artifacts.
 *
 * Not a test: its table is compared by hand before and after a change that must not add any. It
 * needs Redis (`GOLDEN_REDIS_URI`), which may be shared, as only the database in that address is
 * counted. Nothing else may use that database meanwhile.
 */
const [RUNS_ARG = '5', ONLY = ''] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const RUNS = Number(RUNS_ARG);
const EXHIBITS = process.argv.includes('--exhibits');
/** The profiler keeps its log in a capped collection, 1 MB if it is not made larger. */
const PROFILE_BYTES = 64 * 1024 * 1024;

type Counts = Record<string, number>;

interface Sample {
  mongo: Counts;
  redis: Counts;
  ms: number;
}

interface Scene {
  name: string;
  /** Creates what all runs of the case share, and returns one run split in two. */
  create: (run: Case) => Promise<{
    /** What has to be there before the counted request. */
    before?: () => Promise<Json>;
    request: (extra: Json) => Promise<unknown>;
  }>;
}

const harness = new Harness({ replicated: true, redis: true, exhibits: EXHIBITS });
const remote = new Remote(harness);
const chat = new Chat(harness);

const perRoute = (route: Route): Scene[] => [
  {
    name: `${route}, plain`,
    create: async (run) => {
      const agent = await run.agent('main');
      return {
        request: () => {
          run.script('main', { text: ['Done'] });
          return finished(remote.post(route, ask(route, agent, 'Hi')));
        },
      };
    },
  },
  {
    name: `${route}, plain, streamed`,
    create: async (run) => {
      const agent = await run.agent('main');
      return {
        request: async () => {
          run.script('main', { text: ['Done'] });
          return received(await ended(await remote.open(route, ask(route, agent, 'Hi'))));
        },
      };
    },
  },
  {
    name: `${route}, stored`,
    create: async (run) => {
      const agent = await run.agent('main');
      return {
        request: () => {
          run.script('main', { text: ['Done'] });
          return finished(remote.post(route, ask(route, agent, 'Hi', { store: true })));
        },
      };
    },
  },
  {
    name: `${route}, continued`,
    create: async (run) => {
      const agent = await run.agent('main');
      return {
        before: async () => {
          run.script('main', { text: ['Blue'] });
          /* Only Responses stores a conversation. */
          const body = ask('responses', agent, 'A colour?', { store: true });
          const id = text(await finished(remote.post('responses', body)), 'id');
          if (route === 'responses') return { previous_response_id: id };
          const stored = await harness.store.db.collection('messages').findOne({ messageId: id });
          return { conversation_id: text(stored, 'conversationId'), parent_message_id: id };
        },
        request: (previous) => {
          run.script('main', { text: ['Done'] });
          const body = ask(route, agent, 'Another?', { store: route === 'responses', ...previous });
          return finished(remote.post(route, body));
        },
      };
    },
  },
  {
    name: `${route}, MCP tool`,
    create: async (run) => {
      const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
      return {
        request: () => {
          const call = { name: 'echo_mcp_bound', args: { value: 'one' } };
          run.script('main', { tools: [call] }, { text: ['Done'] });
          return finished(remote.post(route, ask(route, agent, 'Use the tool')));
        },
      };
    },
  },
  {
    name: `${route}, subagent`,
    create: async (run) => {
      const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
      const agent = await run.agent('main', {
        subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
      });
      return {
        request: () => {
          const call = { name: 'subagent', args: { description: 'Look', subagent_type: child } };
          run.script('main', { tools: [call] }, { text: ['Done'] });
          run.script('child', { text: ['Found'] });
          return finished(remote.post(route, ask(route, agent, 'Delegate')));
        },
      };
    },
  },
];

const SCENES: Scene[] = [
  ...ROUTES.flatMap(perRoute),
  ...[false, true].map((tool) => ({
    name: `chat${tool ? ', MCP tool' : ', plain'}`,
    create: async (run: Case) => {
      const agent = await run.agent('main', {
        tools: [...(tool ? ['echo_mcp_plain'] : []), ...(EXHIBITS ? ['artifact_tools'] : [])],
      });
      return {
        request: async () => {
          const call = { name: 'echo_mcp_plain', args: { value: 'one' } };
          run.script('main', ...(tool ? [{ tools: [call] }] : []), { text: ['Done'] });
          const { seen } = await chat.run(chat.turn(agent, 'Hi'));
          while (!(await chat.idle())) await pause(50);
          return seen;
        },
      };
    },
  })),
  ...[false, true].map((tool) => ({
    name: `responses, background${tool ? ', MCP tool' : ''}`,
    create: async (run: Case) => {
      const agent = await run.agent('main', { tools: tool ? ['echo_mcp_bound'] : [] });
      return {
        request: async () => {
          const call = { name: 'echo_mcp_bound', args: { value: 'one' } };
          run.script('main', ...(tool ? [{ tools: [call] }] : []), { text: ['Done'] });
          const body = ask('responses', agent, 'Hi', { background: true });
          const accepted = await remote.post('responses', body);
          const id = text(accepted.body, 'id');
          /* Read from the database: polling the route would be counted with the run. */
          const responses = harness.store.db.collection('storedresponses');
          while (!over(await responses.findOne({ responseId: id }))) await pause(50);
          return accepted.body;
        },
      };
    },
  })),
];

async function finished(reply: Promise<{ status: number; body: unknown }>): Promise<unknown> {
  const { status, body } = await reply;
  if (status !== 200) throw new Error(`The run was refused: ${JSON.stringify(body)}`);
  return body;
}

async function ended<T extends { ended: Promise<unknown> }>(stream: T): Promise<T> {
  await stream.ended;
  return stream;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `find agents`, `update messages` and so on: what was asked of MongoDB, and where. */
function operation(entry: Document): string {
  const collection = String(entry.ns).split('.').slice(1).join('.');
  const [command = entry.op] = Object.keys(entry.command ?? {});
  const name = entry.op === 'command' || entry.op === 'query' ? command : entry.op;
  return `${name} ${collection}`;
}

function add(counts: Counts, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Counts what the server asks of both stores while `work` runs and until it has settled. */
async function count(monitor: Redis, work: () => Promise<unknown>): Promise<Sample> {
  const { db } = harness.store;
  const redis: Counts = {};
  const listen = (_time: string, args: string[], source: string, database: string) => {
    /* What a script does inside Redis is part of the one command that ran it. */
    if (database === DATABASE && source !== 'lua') add(redis, args[0].toLowerCase());
  };
  monitor.on('monitor', listen);
  const from = new Date();
  await work();
  await harness.store.settled(async () =>
    (await harness.store.fresh('agentkeyruns')).every((row) => row.state !== 'running'),
  );
  const until = new Date();
  monitor.off('monitor', listen);
  const entries = await db
    .collection('system.profile')
    .find({ ts: { $gte: from, $lte: until }, appName: { $ne: 'golden' } })
    .toArray();
  const mongo: Counts = {};
  for (const entry of entries) add(mongo, operation(entry));
  return { mongo, redis, ms: until.getTime() - from.getTime() };
}

const sum = (counts: Counts) => Object.values(counts).reduce((total, value) => total + value, 0);

/**
 * The lowest value, and the highest where the runs differ. The server's own timers can only add to
 * a run, so the lowest is the run's own.
 */
function spread(values: number[]): string {
  const [low, high] = [Math.min(...values), Math.max(...values)];
  return low === high ? String(low) : `${low} (to ${high})`;
}

function detail(samples: Counts[]): string[] {
  const keys = [...new Set(samples.flatMap((counts) => Object.keys(counts)))].sort();
  return keys.map((key) => `  ${spread(samples.map((counts) => counts[key] ?? 0))} ${key}`);
}

const DATABASE = new URL(REDIS_URI).pathname.slice(1) || '0';

async function main(): Promise<void> {
  const client = new Redis(REDIS_URI);
  const monitor = await client.monitor();
  await harness.start();
  try {
    const { db } = harness.store;
    await db.createCollection('system.profile', { capped: true, size: PROFILE_BYTES });
    await db.command({ profile: 2 });

    const idle = await count(monitor, () => pause(30_000));
    console.log(`Idle for 30 s: ${sum(idle.mongo)} MongoDB, ${sum(idle.redis)} Redis`);
    console.log([...detail([idle.mongo]), ...detail([idle.redis])].join('\n'));

    const table = ['| Case | MongoDB | Redis |', '|---|---|---|'];
    for (const scene of SCENES.filter(({ name }) => name.includes(ONLY))) {
      const { before, request } = await scene.create(new Case(harness));
      const samples: Sample[] = [];
      /* The first run fills the caches and is not counted. */
      for (let index = 0; index <= RUNS; index++) {
        harness.provider.clear();
        await harness.store.mark();
        const previous = (await before?.()) ?? {};
        if (before) await harness.store.settled(async () => true);
        const sample = await count(monitor, () => request(previous));
        if (index > 0) samples.push(sample);
      }
      const mongo = samples.map((sample) => sample.mongo);
      const redis = samples.map((sample) => sample.redis);
      table.push(`| ${scene.name} | ${spread(mongo.map(sum))} | ${spread(redis.map(sum))} |`);
      console.log(`\n${scene.name} (${spread(samples.map(({ ms }) => ms))} ms)`);
      console.log([' MongoDB', ...detail(mongo), ' Redis', ...detail(redis)].join('\n'));
    }
    console.log(`\n${table.join('\n')}`);
  } finally {
    monitor.disconnect();
    client.disconnect();
    await harness.stop();
  }
}

await main();
