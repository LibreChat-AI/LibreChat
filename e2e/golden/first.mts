import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Document } from 'mongodb';
import type { Client, Stream } from './client.mts';
import type { Attempt } from './provider.mts';
import type { Json } from './json.mts';
import { Case, Harness } from './harness.mts';
import { Gate } from './timeline.mts';
import { MODELS } from './config.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Compares how long a chat run takes to start on two builds of the server.
 *
 *   npm run build:api   (in both checkouts)
 *   node e2e/golden/first.mts --before <checkout> [--runs 1000] [--block 10] [--warm 20] [--rounds 20]
 *     [--delays 0,5] [--scenes plain,setup,long] [--calibrate] [--out result.json]
 *
 * Not a test: it is read by hand, or by the manual "Golden first token" workflow. Two servers run
 * side by side on one database, one from `--before` and one from this checkout, and the runs
 * alternate between them in blocks, so that a slower machine slows both alike. Both are started
 * the same way, beside the server that sets each scene up, and both are replaced each round: one
 * server process can be a few percent faster or slower than another of the same build, and
 * fresh pairs average that out.
 *
 * Each run records two times from sending the message: until the model receives its request,
 * which is the part the server controls, and until the browser receives the first text.
 *
 * The rule a change must pass:
 * - With 5 ms added per query, as with a database on another machine, the 95% range of the change
 *   stays under +2%.
 * - With no delay, every median is at most 1 ms slower. Without a database to wait for, one server
 *   process can be several percent faster than another of the same build, so these rows catch
 *   only a gross regression, such as added work on every turn; otherwise they are information.
 *
 * `--calibrate` first compares this checkout with itself at 5 ms per query. Its range must include
 * 0 and stay within ±1.5%; otherwise the machine or the method cannot tell builds apart, and the
 * comparison does not count.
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

const BEFORE = option('before', '');
const RUNS = Number(option('runs', '1000'));
const BLOCK = Number(option('block', '10'));
/** Runs per side before measuring, so neither server measures while it still compiles. */
const WARM = Number(option('warm', '20'));
/** Pairs of servers per scene, each started fresh, sharing the runs. */
const ROUNDS = Number(option('rounds', '20'));
const DELAYS = option('delays', '0,5').split(',').map(Number);
const SCENES = option('scenes', 'plain,setup,long').split(',');
const OUT = option('out', '');
const CALIBRATE = process.argv.includes('--calibrate');
/** Earlier turns of the long conversation. */
const HISTORY = 20;
/** Milliseconds added per query in the case that decides: the change's range stays under +2%. */
const GATE = { delayMs: 5, share: 0.02 };
/** Without that delay, a median at most this much slower: a gross regression only. */
const FLOOR_MS = 1;
/** How far the range of the same build against itself may reach, which must also include 0. */
const NOISE = 0.015;

if (!BEFORE && !CALIBRATE) {
  console.error('Name the checkout to compare with: --before <path>, or use --calibrate');
  process.exit(2);
}

interface Side {
  name: 'before' | 'after';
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
  provider.script(MODELS.main, { text: ['Done'] });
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

interface Row {
  scene: string;
  delayMs: number;
  point: 'model' | 'text';
  before: { p10: number; p50: number; p90: number };
  after: { p10: number; p50: number; p90: number };
  change: number;
  /** The 95% confidence interval of `change`. */
  range: [number, number];
  within: boolean;
}

/** Runs of each side, one list per round. */
type Samples = Record<Side['name'], Sample[][]>;

function compare(scene: string, delayMs: number, samples: Samples): Row[] {
  return (['model', 'text'] as const).map((point) => {
    const rounds = (side: Side['name']) =>
      samples[side].map((runs) => runs.map((sample) => sample[point]));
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
      within:
        delayMs === GATE.delayMs
          ? range[1] < GATE.share
          : median(after) - median(before) <= FLOOR_MS,
    };
  });
}

/** Starts one server per side, `first` first, and stops both however the round ends. */
async function round(
  harness: Harness,
  delayMs: number,
  roots: Record<Side['name'], string | undefined>,
  first: Side['name'],
  body: (sides: Side[]) => Promise<void>,
): Promise<void> {
  const started: Partial<Record<Side['name'], Awaited<ReturnType<Harness['beside']>>>> = {};
  try {
    for (const name of first === 'before'
      ? (['before', 'after'] as const)
      : (['after', 'before'] as const))
      started[name] = await harness.beside({ queryMs: delayMs, root: roots[name] });
    const { before, after } = started;
    if (!before || !after) throw new Error('A server did not start');
    await body([
      { name: 'before', client: before.client },
      { name: 'after', client: after.client },
    ]);
  } finally {
    await Promise.all(Object.values(started).map(({ server }) => server.stop()));
  }
}

async function measureScenes(delayMs: number, root: string, names: string[]): Promise<Row[]> {
  const harness = new Harness({ queryMs: delayMs });
  await harness.start();
  try {
    const rows: Row[] = [];
    for (const name of names) {
      const { next, check } = await SCENE_BY_NAME[name](harness);
      const samples: Samples = { before: [], after: [] };
      for (let r = 0; r < ROUNDS; r++) {
        const runs = Math.floor(RUNS / ROUNDS) + (r < RUNS % ROUNDS ? 1 : 0);
        const these: Record<Side['name'], Sample[]> = { before: [], after: [] };
        samples.before.push(these.before);
        samples.after.push(these.after);
        await round(
          harness,
          delayMs,
          { before: root, after: undefined },
          r % 2 ? 'after' : 'before',
          async (sides) => {
            /** A few runs on each side first, which load what the first run of a server loads. */
            for (const side of sides)
              for (let warm = 0; warm < WARM; warm++) {
                await measure(harness, side, await next());
                check?.(harness.provider.attempts[harness.provider.attempts.length - 1]);
              }
            for (let done = 0; done < runs; done += BLOCK) {
              /** Each pair of blocks runs before, after, after, before, so going first or second
               *  costs both sides alike. */
              const order = (done / BLOCK) % 2 === 0 ? sides : [...sides].reverse();
              for (const side of order) {
                for (let run = 0; run < Math.min(BLOCK, runs - done); run++) {
                  these[side.name].push(await measure(harness, side, await next()));
                }
              }
            }
          },
        );
      }
      rows.push(...compare(name, delayMs, samples));
      console.log(`${name}, ${delayMs} ms per query: done`);
    }
    return rows;
  } finally {
    await harness.stop();
  }
}

const ms = (value: number) => `${value.toFixed(2)} ms`;
const share = (value: number) => `${(value * 100).toFixed(2)}%`;

function table(rows: Row[]): string {
  const head =
    '| Scene | Added per query | Until | Before p50 | After p50 | Change | 95% range | Within the limit |';
  const lines = rows.map(
    (row) =>
      `| ${row.scene} | ${row.delayMs} ms | ${row.point === 'model' ? 'the model' : 'first text'} | ` +
      `${ms(row.before.p50)} | ${ms(row.after.p50)} | ${share(row.change)} | ${share(row.range[0])} to ${share(row.range[1])} | ` +
      `${row.within ? 'yes' : 'no'} |`,
  );
  return [head, '|---|---|---|---|---|---|---|---|', ...lines].join('\n');
}

const report: { runs: number; block: number; calibration?: Row[]; rows?: Row[]; busy?: boolean } = {
  runs: RUNS,
  block: BLOCK,
};
const here = path.join(import.meta.dirname, '..', '..');
const summary: string[] = [`Runs per side: ${RUNS}, in blocks of ${BLOCK}.`];

if (CALIBRATE) {
  report.calibration = await measureScenes(GATE.delayMs, here, ['plain']);
  report.busy = report.calibration.some(
    ({ range: [low, high] }) => low > 0 || high < 0 || low < -NOISE || high > NOISE,
  );
  summary.push('\n**The same build on both sides**\n', table(report.calibration));
  if (report.busy)
    summary.push(
      '\nThe same build is told apart from itself, or its range passes ±1.5%: the comparison below does not count.',
    );
}
if (BEFORE) {
  report.rows = [];
  for (const delay of DELAYS) report.rows.push(...(await measureScenes(delay, BEFORE, SCENES)));
  summary.push('\n**Before against after**\n', table(report.rows));
}

const markdown = summary.join('\n');
console.log(`\n${markdown}\n`);
if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY)
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
process.exit(report.busy || report.rows?.some((row) => !row.within) ? 1 : 0);
