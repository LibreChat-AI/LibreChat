import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import type { Route } from './remote.mts';
import type { Started } from './chat.mts';
import type { Stream } from './client.mts';
import type { Json } from './json.mts';
import { ask, over, received, Remote, ROUTES } from './remote.mts';
import { Case, Harness } from './harness.mts';
import { REDIS_KEY_PREFIX, REDIS_URI } from './server.mts';
import { A2A, message, states } from './a2a.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { COUNTED } from './config.mts';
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
 *
 * The counts compared are exact: two counts of the same build give the same numbers. What would
 * make them vary is kept out of them and shown apart with each case:
 * - Redis `ping`, the client's keepalive, which follows the clock.
 * - Server timers that have no switch (`BACKGROUND`). Leader renewal does have one, and the server
 *   runs with it off (`COUNTED` in `config.mts`); the script refuses to count without it.
 * - Cache refills. Roles stay cached longer than a count takes (`COUNTED`); the configuration
 *   cache expires every minute, so a run that refills it is run again. A refill in every try is
 *   the run's own work and is counted.
 * Some operations still vary on one build (`VARYING`, marked in the report): compare those with
 * the range of the build before.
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
  /** Keepalives and background timers: shown, not compared. */
  aside: Counts;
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

/** Timers of the server with no switch: their operations are shown, never compared. */
const BACKGROUND = {
  mongo: ['schedules', 'scheduleruns', 'browser_setup_budget', 'browser_setup_sessions'],
  redis: ['::stream:schedule_reconcile:v1', '::LeadingServerUUID'],
};
/** Reads that refill a cache whose entries expire on a clock. */
const REFILLS = ['find roles', 'find configs'];
/** Tries of a run that each refilled a cache, before the refill is counted as its own. */
const TRIES = 3;
/**
 * Operations that still vary between runs of the same build, with what was found about each. They
 * are compared, but against the range of the build before, not one number.
 */
const VARYING: Record<string, string> = {
  'Redis srem': 'differs when the active-jobs poll reads the job before its drain is recorded',
  'Redis hgetall': 'with that poll',
  'MongoDB find agenttriggerdeliveries': 'the trigger poller, a timer, reads it too',
  'Redis get': 'an MCP cache refill, seen only in Redis',
  'Redis set': 'the same refill',
};

const harness = new Harness({
  replicated: true,
  redis: true,
  exhibits: EXHIBITS,
  counted: true,
});
const remote = new Remote(harness);
const chat = new Chat(harness);
const a2a = new A2A(harness);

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
  {
    name: 'chat, after an approval',
    create: async (run: Case) => {
      const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
      let started: Started;
      let stream: Stream;
      let paused: unknown;
      return {
        /* The run up to its pause is not counted. */
        before: async () => {
          const call = { name: 'guarded_mcp_plain', args: { value: 'one' } };
          run.script('main', { tools: [call] }, { text: ['Done'] });
          started = await chat.start(chat.turn(agent, 'Use the tool'));
          stream = await chat.follow(started);
          paused = at((await chat.paused(started)).body, 'pendingAction');
          return {};
        },
        request: async () => {
          const call = text(paused, 'payload', 'action_requests', 0, 'tool_call_id');
          const resumed = await chat.resume({
            conversationId: started.conversation,
            generationCreatedAt: started.createdAt,
            agent_id: agent,
            endpoint: 'agents',
            actionId: text(paused, 'actionId'),
            decisions: [{ tool_call_id: call, decision: 'approve' }],
          });
          await stream.ended;
          while (!(await chat.idle())) await pause(50);
          return resumed;
        },
      };
    },
  },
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
  ...[0, 5, 15].map((seconds) => ({
    name: `A2A${seconds ? `, streamed for ${seconds} s` : ', plain'}`,
    create: async (run: Case) => {
      const agent = await run.agent('main');
      return {
        request: async () => {
          const hold = seconds ? new Gate() : undefined;
          run.script('main', { text: ['Done'], hold });
          const sent = message(randomUUID(), 'Hi');
          if (!hold) return a2a.call(agent, 'SendMessage', sent);
          const stream = await a2a.open(agent, 'SendStreamingMessage', sent);
          await pause(seconds * 1000);
          hold.open();
          await stream.ended;
          return states(stream);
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

/** The key a Redis command names: a script's first key, or the command's first argument. */
function key(args: string[]): string {
  const name = args[0].toLowerCase();
  return (name === 'eval' || name === 'evalsha' ? args[3] : args[1]) ?? '';
}

/** Counts what the server asks of both stores while `work` runs and until it has settled. */
async function count(monitor: Redis, work: () => Promise<unknown>): Promise<Sample> {
  const { db } = harness.store;
  const redis: Counts = {};
  const aside: Counts = {};
  const listen = (_time: string, args: string[], source: string, database: string) => {
    /* What a script does inside Redis is part of the one command that ran it. */
    if (database !== DATABASE || source === 'lua') return;
    const name = args[0].toLowerCase();
    const named = key(args);
    if (name === 'ping') add(aside, 'Redis ping');
    else if (BACKGROUND.redis.some((end) => named.endsWith(end)))
      add(aside, `Redis ${name} ${named.slice(REDIS_KEY_PREFIX.length)}`);
    else add(redis, name);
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
  for (const entry of entries) {
    const name = operation(entry);
    const collection = name.slice(name.indexOf(' ') + 1);
    if (BACKGROUND.mongo.includes(collection)) add(aside, `MongoDB ${name}`);
    else add(mongo, name);
  }
  return { mongo, redis, aside, ms: until.getTime() - from.getTime() };
}

/** Refuses to count on a server without the settings that keep counts exact. */
function assertCounted(): void {
  const { env, config } = harness.server;
  const missing = [
    ...Object.entries(COUNTED.env)
      .filter(([name, value]) => env[name] !== value)
      .map(([name]) => name),
    ...Object.entries(COUNTED.config.roleCache)
      .filter(([name, value]) => at(config, 'roleCache', name) !== value)
      .map(([name]) => `roleCache.${name}`),
  ];
  if (missing.length)
    throw new Error(`Not counting: the server runs without ${missing.join(', ')} (COUNTED)`);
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

function detail(samples: Counts[], store = ''): string[] {
  const keys = [...new Set(samples.flatMap((counts) => Object.keys(counts)))].sort();
  return keys.map((key) => {
    const note = VARYING[`${store} ${key}`];
    return `  ${spread(samples.map((counts) => counts[key] ?? 0))} ${key}${note ? `  (varies: ${note})` : ''}`;
  });
}

const DATABASE = new URL(REDIS_URI).pathname.slice(1) || '0';

async function main(): Promise<void> {
  const client = new Redis(REDIS_URI);
  const monitor = await client.monitor();
  await harness.start();
  try {
    assertCounted();
    const { db } = harness.store;
    await db.createCollection('system.profile', { capped: true, size: PROFILE_BYTES });
    await db.command({ profile: 2 });

    const idle = await count(monitor, () => pause(30_000));
    const quiet = sum(idle.mongo) + sum(idle.redis);
    console.log(`Idle for 30 s: ${quiet} compared, ${sum(idle.aside)} aside`);
    console.log(
      [...detail([idle.mongo]), ...detail([idle.redis]), ...detail([idle.aside])].join('\n'),
    );

    const table = ['| Case | MongoDB | Redis |', '|---|---|---|'];
    for (const scene of SCENES.filter(({ name }) => name.includes(ONLY))) {
      const { before, request } = await scene.create(new Case(harness));
      const samples: Sample[] = [];
      let again = 0;
      /* The first run fills the caches and is not counted. */
      for (let index = 0; index <= RUNS; index++) {
        for (let tries = 1; ; tries++) {
          harness.provider.clear();
          await harness.store.mark();
          const previous = (await before?.()) ?? {};
          if (before) await harness.store.settled(async () => true);
          const sample = await count(monitor, () => request(previous));
          const refilled = REFILLS.some((name) => sample.mongo[name]);
          if (index > 0 && refilled && tries < TRIES) {
            again++;
            continue;
          }
          if (index > 0) samples.push(sample);
          break;
        }
      }
      const mongo = samples.map((sample) => sample.mongo);
      const redis = samples.map((sample) => sample.redis);
      const aside = samples.map((sample) => sample.aside);
      table.push(`| ${scene.name} | ${spread(mongo.map(sum))} | ${spread(redis.map(sum))} |`);
      console.log(`\n${scene.name} (${spread(samples.map(({ ms }) => ms))} ms)`);
      console.log(
        [' MongoDB', ...detail(mongo, 'MongoDB'), ' Redis', ...detail(redis, 'Redis')].join('\n'),
      );
      console.log([' Not compared', ...detail(aside)].join('\n'));
      if (again) console.log(`  ${again} run again after a cache refill`);
    }
    console.log(`\n${table.join('\n')}`);
  } finally {
    monitor.disconnect();
    client.disconnect();
    await harness.stop();
  }
}

await main();
