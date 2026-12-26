import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { Document } from 'mongodb';
import type { Client, Stream } from './client.mts';
import type { Attempt } from './provider.mts';
import type { Json } from './json.mts';
import type { Row, Verdict } from './rule.mts';
import type { Name, Pair, Seat } from './seats.mts';
import { calibrated, RULE, verdict } from './rule.mts';
import { Case, Harness } from './harness.mts';
import { Gate } from './timeline.mts';
import { MODELS } from './config.mts';
import { seats } from './seats.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Compares how long a chat run takes to start on two builds of the server.
 *
 *   node e2e/golden/first.mts --builds <folder> [--calibrate] [--runs 1000] [--block 10] [--warm 20]
 *     [--rounds 20] [--delays 0,5] [--scenes plain,setup,long] [--out result.json]
 *
 * The folder holds two installed and built checkouts, `before` and `after`, and for `--calibrate`
 * also `same`, a copy of `after`. They are moved during the run, so npm's links between the
 * workspaces must be relative: not on Windows.
 *
 * Not a test: it is read by hand, or by the manual "Golden first token" workflow. Two servers run
 * side by side on one database, one of each build, and the runs alternate between them in blocks,
 * so that a slower machine slows both alike. Both are replaced each round: one server process can
 * be a few percent faster or slower than another of the same build, and fresh pairs average that
 * out. Where a build sits matters as much, and so does which side is warmed up and measured first,
 * so the two trade places and take turns at both (`seats.mts`). Neither is this checkout, whose
 * server sets each scene up.
 *
 * Each run records two times from sending the message: until the model receives its request,
 * which is the part the server controls, and until the browser receives the first text. The model
 * ends its answer only after that, as a real one does: Node may send the first text only when the
 * work at hand is done, and with a whole answer at once that includes the end of the run.
 *
 * `rule.mts` holds the rule a change must pass, and `e2e/README.md` the reasons for its numbers.
 * The rows with 5 ms added per query decide, as with a database on another machine. Without a
 * database to wait for, one server process can be several percent faster than another of the same
 * build, so the rows with no delay catch only a gross regression, such as added work on every turn.
 *
 * `--calibrate` first compares `after` with its copy at 5 ms per query. If that misses the
 * rule, the machine or the method cannot tell builds apart, and the comparison does not count.
 */
const PROTOCOL = { 'X-LibreChat-Generation-Protocol': '2' };
/** The app refuses requests that do not look like a browser's on its own routes. */
const BROWSER =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const NOTES = 'A line of notes for the run to read.\n'.repeat(200);

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const BUILDS = path.resolve(option('builds', ''));
const RUNS = Number(option('runs', '1000'));
const BLOCK = Number(option('block', '10'));
/** Runs per side before measuring, so neither server measures while it still compiles. */
const WARM = Number(option('warm', '20'));
/** Pairs of servers per scene, each started fresh, sharing the runs. Four make a full turn. */
const ROUNDS = Number(option('rounds', '20'));
const DELAYS = option('delays', '0,5').split(',').map(Number);
const SCENES = option('scenes', 'plain,setup,long').split(',');
const OUT = option('out', '');
const CALIBRATE = process.argv.includes('--calibrate');
/** The `after` side executes its runs in a process of their own. Both sides then use Redis. */
const HOST = process.argv.includes('--host');
/** Earlier turns of the long conversation. */
const HISTORY = 20;

const missing = ['before', 'after', ...(CALIBRATE ? ['same'] : [])].filter(
  (name) => !fs.existsSync(path.join(BUILDS, name, 'e2e', 'golden', 'boot.cjs')),
);
if (missing.length) {
  console.error(`No checkout in --builds ${BUILDS}: ${missing.join(', ')}`);
  process.exit(2);
}

interface Side {
  name: Name;
  client: Client;
}

interface Sample {
  model: number;
  text: number;
}

/** What a run of the scene sends, made fresh for each run. */
type Next = () => Promise<Json>;
/** Throws unless the model's request shows the scene, so that a mistake cannot look fast. */
type Check = (attempt: Attempt) => void;
type Scene = (harness: Harness) => Promise<{ next: Next; check?: Check }>;

/** One agent, no tools. */
const plain: Scene = async (harness) => {
  const chat = new Chat(harness);
  const agent = await new Case(harness).agent('main');
  return { next: async () => chat.turn(agent, 'Hi') };
};

/** An agent with an MCP tool and a subagent, asked about an attached file. */
const setup: Scene = async (harness) => {
  const chat = new Chat(harness);
  const run = new Case(harness);
  const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
  const agent = await run.agent('main', {
    tools: ['echo_mcp_plain'],
    subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
  });
  const files = [await upload(harness, agent, 'notes.txt', NOTES)];
  return {
    next: async () => chat.turn(agent, 'What do the notes say?', { files }),
    check: (attempt) => {
      const missing = ['echo', 'subagent'].filter(
        (name) => !attempt.tools.some((tool) => tool.includes(name)),
      );
      if (missing.length) throw new Error(`No ${missing.join(', ')} tool: ${attempt.tools}`);
      if (!JSON.stringify(attempt.messages).includes('A line of notes'))
        throw new Error('The file did not reach the model');
    },
  };
};

/** Waits until the conversation has stored the given number of messages. */
async function saved(harness: Harness, conversation: string, count: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  const messages = harness.store.db.collection('messages');
  while ((await messages.countDocuments({ conversationId: conversation })) < count) {
    if (Date.now() > deadline) throw new Error(`The conversation never stored ${count} messages`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Uploads a file to attach to a message, as the browser does, and returns what it gets back. */
async function upload(
  harness: Harness,
  agent: string,
  name: string,
  content: string,
): Promise<unknown> {
  const form = new FormData();
  form.append('endpoint', 'agents');
  form.append('endpointType', '');
  form.append('file', new Blob([content], { type: 'text/plain' }), name);
  form.append('file_id', randomUUID());
  form.append('message_file', 'true');
  form.append('agent_id', agent);
  const response = await fetch(`${harness.server.origin}/api/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${harness.owner.token}`, 'User-Agent': BROWSER },
    body: form,
  });
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(`Upload: ${response.status} ${JSON.stringify(body)}`);
  return body;
}

/** A later turn in a conversation of many turns, copied for each run so that none grows. */
const long: Scene = async (harness) => {
  const chat = new Chat(harness);
  /** No summary may replace the history: that would add a model call to each run. */
  const agent = await new Case(harness).agent('main', {
    model_parameters: { maxContextTokens: 1_000_000 },
  });
  let parent: string | undefined;
  let conversation: string | null = null;
  for (let turn = 0; turn < HISTORY; turn++) {
    harness.provider.script(MODELS.main, {
      text: [`Answer ${turn}. ${'More words. '.repeat(10)}`],
    });
    const extra = parent ? { conversationId: conversation, parentMessageId: parent } : {};
    const { started } = await chat.run(chat.turn(agent, `Question ${turn}`, extra));
    conversation = started.conversation;
    /** The stream ends before the reply is stored; the next turn must follow this reply. */
    await saved(harness, conversation, (turn + 1) * 2);
    parent = (await chat.last(conversation)).reply;
  }
  const db = harness.store.db;
  const messages = await db
    .collection('messages')
    .find({ conversationId: conversation })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();
  const original = await db.collection('conversations').findOne({ conversationId: conversation });
  if (!original || !parent) throw new Error('The long conversation was not saved');
  const next = async () => {
    const id = randomUUID();
    const ids = new Map(messages.map((row) => [String(row.messageId), randomUUID()]));
    const copy = (row: Document): Document => {
      const { _id, ...rest } = row;
      const parentId = String(row.parentMessageId);
      return {
        ...rest,
        conversationId: id,
        messageId: ids.get(String(row.messageId)),
        parentMessageId: ids.get(parentId) ?? parentId,
      };
    };
    await db.collection('messages').insertMany(messages.map(copy));
    const { _id, ...conversationRest } = original;
    await db.collection('conversations').insertOne({ ...conversationRest, conversationId: id });
    return chat.turn(agent, 'And one more?', {
      conversationId: id,
      parentMessageId: ids.get(String(parent)),
    });
  };
  return {
    next,
    check: (attempt) => {
      const sent = JSON.stringify(attempt.messages);
      if (attempt.messages.length < HISTORY * 2 || sent.includes('Conversation Summary'))
        throw new Error(`The model got ${attempt.messages.length} messages, not the history`);
    },
  };
};

const SCENE_BY_NAME: Record<string, Scene> = { plain, setup, long };
const unknown = SCENES.filter((name) => !(name in SCENE_BY_NAME));
if (unknown.length) {
  console.error(`Unknown scenes: ${unknown.join(', ')}. Use plain, setup or long.`);
  process.exit(2);
}

/** Starts the run on one server, follows it as a browser does, and times both points. */
async function measure(harness: Harness, side: Side, body: Json): Promise<Sample> {
  const { timeline, provider, owner } = harness;
  timeline.clear();
  const hold = new Gate();
  provider.script(MODELS.main, { text: ['Done'], hold });
  provider.followed = new Gate();
  const start = performance.now();
  const reply = await side.client.send('/api/agents/chat/agents', {
    token: owner.token,
    headers: PROTOCOL,
    body,
  });
  if (reply.status >= 300)
    throw new Error(`${side.name}: ${reply.status} ${JSON.stringify(reply.body)}`);
  const query = new URLSearchParams({
    generationProtocolVersion: '2',
    generationCreatedAt: String(at(reply.body, 'generationCreatedAt')),
  });
  const conversation = text(reply.body, 'conversationId');
  const stream: Stream = await side.client.stream(
    `/api/agents/chat/stream/${conversation}?${query}`,
    {
      token: owner.token,
      headers: PROTOCOL,
      step: 'stream',
    },
  );
  provider.followed.open();
  const model = await timeline.time('provider', MODELS.main, 1, 60_000);
  const first = await timeline.time('client', 'stream first text', 1, 60_000);
  hold.open();
  await stream.ended;
  await idle(harness, side.client);
  return { model: model - start, text: first - start };
}

/** Waits until the owner has no run left, so that runs never overlap. */
async function idle(harness: Harness, client: Client): Promise<void> {
  for (;;) {
    const active = await client.expect('/api/agents/chat/active', { token: harness.owner.token });
    if (at(active, 'activeJobIds', 0) === undefined) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
}

/**
 * The range that holds the true change of the median 95% of the time, from resampling: whole
 * rounds first, each with its pair of servers, then the runs within each round, so that the range
 * holds how much one server process differs from another as well as how much runs differ. A range
 * that includes 0 means the runs cannot tell the two builds apart.
 */
function interval(before: number[][], after: number[][], draws = 1000): [number, number] {
  const pick = <T,>(values: T[]): T[] =>
    Array.from({ length: values.length }, () => values[Math.floor(Math.random() * values.length)]);
  const indexes = before.map((_, index) => index);
  const changes = Array.from({ length: draws }, () => {
    const chosen = pick(indexes);
    const base = median(chosen.flatMap((index) => pick(before[index])));
    return (median(chosen.flatMap((index) => pick(after[index]))) - base) / base;
  });
  return [percentile(changes, 0.025), percentile(changes, 0.975)];
}

/** Runs of each side, one list per round. */
type Samples = Record<Name, Sample[][]>;

function compare(scene: string, delayMs: number, samples: Samples): Row[] {
  return (['model', 'text'] as const).map((point) => {
    const rounds = (side: Name) => samples[side].map((runs) => runs.map((sample) => sample[point]));
    const before = rounds('before').flat();
    const after = rounds('after').flat();
    const stats = (values: number[]) => ({
      p10: percentile(values, 0.1),
      p50: median(values),
      p90: percentile(values, 0.9),
    });
    const change = (median(after) - median(before)) / median(before);
    const range = interval(rounds('before'), rounds('after'));
    return {
      scene,
      delayMs,
      point,
      before: stats(before),
      after: stats(after),
      change,
      range,
    };
  });
}

/** Runs the body with both builds in their places, and puts them back however it ends. */
async function seated(pair: Pair, places: Pair, body: () => Promise<void>): Promise<void> {
  const moved: [string, string][] = [];
  try {
    for (const name of ['before', 'after'] as const) {
      const move: [string, string] = [
        path.join(BUILDS, pair[name]),
        path.join(BUILDS, places[name]),
      ];
      fs.renameSync(...move);
      moved.push(move);
    }
    await body();
  } finally {
    for (const [from, to] of moved) fs.renameSync(to, from);
  }
}

/** Starts one server per side, `first` first, hands them over with `lead` first, and stops both. */
async function round(
  harness: Harness,
  delayMs: number,
  { first, lead, places }: Seat,
  hosted: boolean,
  body: (sides: Side[]) => Promise<void>,
): Promise<void> {
  const started: Partial<Record<Name, Awaited<ReturnType<Harness['beside']>>>> = {};
  try {
    for (const name of first === 'before'
      ? (['before', 'after'] as const)
      : (['after', 'before'] as const))
      started[name] = await harness.beside({
        queryMs: delayMs,
        root: path.join(BUILDS, places[name]),
        redis: HOST,
        host: hosted && name === 'after',
      });
    const { before, after } = started;
    if (!before || !after) throw new Error('A server did not start');
    const sides: Side[] = [
      { name: 'before', client: before.client },
      { name: 'after', client: after.client },
    ];
    await body(lead === 'before' ? sides : sides.reverse());
  } finally {
    await Promise.all(Object.values(started).map(({ server }) => server.stop()));
  }
}

async function measureScenes(
  delayMs: number,
  pair: Pair,
  names: string[],
  hosted = false,
): Promise<Row[]> {
  const harness = new Harness({ queryMs: delayMs, redis: HOST, host: HOST });
  await harness.start();
  try {
    const rows: Row[] = [];
    for (const name of names) {
      const { next, check } = await SCENE_BY_NAME[name](harness);
      const samples: Samples = { before: [], after: [] };
      for (let r = 0; r < ROUNDS; r++) {
        const runs = Math.floor(RUNS / ROUNDS) + (r < RUNS % ROUNDS ? 1 : 0);
        const these: Record<Name, Sample[]> = { before: [], after: [] };
        samples.before.push(these.before);
        samples.after.push(these.after);
        const seat = seats(r);
        await seated(pair, seat.places, () =>
          round(harness, delayMs, seat, hosted, async (sides) => {
            /** A few runs on each side first, which load what the first run of a server loads. */
            for (const side of sides)
              for (let warm = 0; warm < WARM; warm++) {
                await measure(harness, side, await next());
                check?.(harness.provider.attempts[harness.provider.attempts.length - 1]);
              }
            for (let done = 0; done < runs; done += BLOCK) {
              /** The blocks run lead, other, other, lead, so a slower moment costs both alike. */
              const order = (done / BLOCK) % 2 === 0 ? sides : [...sides].reverse();
              for (const side of order) {
                for (let run = 0; run < Math.min(BLOCK, runs - done); run++) {
                  these[side.name].push(await measure(harness, side, await next()));
                }
              }
            }
          }),
        );
        report.rounds.push({
          scene: name,
          delayMs,
          pair,
          ...seat,
          model: {
            before: median(these.before.map((sample) => sample.model)),
            after: median(these.after.map((sample) => sample.model)),
          },
        });
      }
      rows.push(...compare(name, delayMs, samples));
      tails.push(...extra(name, delayMs, hosted, samples));
      console.log(`${name}, ${delayMs} ms per query: done`);
    }
    return rows;
  } finally {
    await harness.stop();
  }
}

/** What the 95th percentile of `after` has on top of that of `before`, with its 95% range. */
function extra(scene: string, delayMs: number, hosted: boolean, samples: Samples): string[] {
  const pick = <T,>(values: T[]): T[] =>
    Array.from({ length: values.length }, () => values[Math.floor(Math.random() * values.length)]);
  return (['model', 'text'] as const).map((point) => {
    const rounds = (side: Name) => samples[side].map((runs) => runs.map((sample) => sample[point]));
    const [before, after] = [rounds('before'), rounds('after')];
    const indexes = before.map((_, index) => index);
    const gaps = Array.from({ length: 1000 }, () => {
      const chosen = pick(indexes);
      const top = (side: number[][]) =>
        percentile(
          chosen.flatMap((i) => pick(side[i])),
          0.95,
        );
      return top(after) - top(before);
    });
    const [low, high] = [percentile(before.flat(), 0.95), percentile(after.flat(), 0.95)];
    return (
      `| ${hosted ? 'separate' : 'same'} | ${scene} | ${delayMs} ms | ${point} | ${ms(low)} | ${ms(high)} | ` +
      `${ms(high - low)} | ${ms(percentile(gaps, 0.025))} to ${ms(percentile(gaps, 0.975))} |`
    );
  });
}

const tails = [
  '| After side | Scene | Added per query | Until | Before p95 | After p95 | Extra | 95% range |',
  '|---|---|---|---|---|---|---|---|',
];
const ms = (value: number) => `${value.toFixed(2)} ms`;
const share = (value: number) => `${(value * 100).toFixed(2)}%`;

function table(rows: Row[], judge: (row: Row) => string): string {
  const head =
    '| Scene | Added per query | Until | Before p50 | After p50 | Change | 95% range | Within the limit |';
  const lines = rows.map(
    (row) =>
      `| ${row.scene} | ${row.delayMs} ms | ${row.point === 'model' ? 'the model' : 'first text'} | ` +
      `${ms(row.before.p50)} | ${ms(row.after.p50)} | ${share(row.change)} | ${share(row.range[0])} to ${share(row.range[1])} | ` +
      `${judge(row)} |`,
  );
  return [head, '|---|---|---|---|---|---|---|---|', ...lines].join('\n');
}

/** The commit of a checkout: a branch given as the build before moves between runs. */
function commit(name: Name): string {
  const args = ['-C', path.join(BUILDS, name), 'rev-parse', 'HEAD'];
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

const report: {
  runs: number;
  block: number;
  calibration?: Row[];
  rows?: (Row & { within: Verdict })[];
  busy?: boolean;
  commits: Pair;
  /** Each round's medians until the model, with where and in which order its servers ran. */
  rounds: (Seat & {
    scene: string;
    delayMs: number;
    pair: Pair;
    model: Record<Name, number>;
  })[];
} = {
  runs: RUNS,
  block: BLOCK,
  commits: { before: commit('before'), after: commit('after') },
  rounds: [],
};
const summary: string[] = [
  `Before: ${report.commits.before}. After: ${report.commits.after}.`,
  `Runs per side: ${RUNS}, in blocks of ${BLOCK}.`,
];

if (CALIBRATE) {
  const copies = { before: 'same', after: 'after' };
  report.calibration = await measureScenes(RULE.delayMs, copies, ['plain']);
  report.busy = !calibrated(report.calibration);
  summary.push(
    '\n**The same build on both sides**\n',
    table(report.calibration, (row) => (calibrated([row]) ? 'yes' : 'no')),
  );
  if (report.busy)
    summary.push(
      `\nThe same build is told apart from itself, or its range passes ±${RULE.noise * 100}%: the comparison below does not count.`,
    );
}
report.rows = [];
for (const delay of DELAYS)
  for (const row of await measureScenes(delay, { before: 'before', after: 'after' }, SCENES, HOST))
    report.rows.push({ ...row, within: verdict(row, report.calibration) });
summary.push(
  '\n**Before against after**\n',
  table(report.rows, (row) => verdict(row, report.calibration)),
);

summary.push('\n**Slowest 5%**\n', tails.join('\n'));

const markdown = summary.join('\n');
console.log(`\n${markdown}\n`);
if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY)
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
process.exit(report.busy || report.rows?.some((row) => row.within === 'no') ? 1 : 0);
