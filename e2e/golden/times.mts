import http from 'node:http';
import { performance } from 'node:perf_hooks';
import type { ToolUse } from './provider.mts';
import { createDraftChecker, draftWorkerPath } from '../../packages/api/dist/index.cjs';
import { Case, Harness } from './harness.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { MODELS } from './config.mts';
import { Chat } from './chat.mts';

/**
 * Measures how long the artifact library takes, with the real server and MongoDB.
 *
 *   npm run build:api && npm run frontend
 *   node e2e/golden/times.mts [runs]
 *
 * Not a test, like `count.mts`: its tables are read by hand. Every row is measured with the local
 * database and once more with 5 ms added to each query, which is closer to a database elsewhere.
 *
 * Run events stay in memory. Redis on the same machine is often reached through a forwarded port
 * (Docker, WSL), and there a write of more than 16 KB took 50 ms, which hid everything else.
 */
type Checker = ReturnType<typeof createDraftChecker>;
type Job = Parameters<Checker['run']>[0];

const RUNS = Number(process.argv[2] ?? '5');
const DELAYS_MS = [0, 5];
const PARALLEL = [1, 10, 50];
const FILES = 50;
const KB = 1024;

const line = 'rows.push({ name: "Seed", count: 12, cells: [1, 2, 3].map((n) => n * 2) });\n';
/** Whole lines of at most this size. */
const script = (bytes: number) => line.repeat(Math.floor(bytes / line.length));
const page = (title: string) =>
  `<!doctype html><title>${title}</title><h1>${title}</h1><p>${'A line of text. '.repeat(1_200)}</p>`;

function summary(samples: number[]): { p50: string; worst: string } {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
  return { p50: `${p50.toFixed(0)} ms`, worst: `${sorted[sorted.length - 1].toFixed(0)} ms` };
}
async function timed(run: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await run();
  return performance.now() - start;
}
async function repeat(run: () => Promise<number>, count = RUNS): Promise<number[]> {
  const samples: number[] = [];
  for (let index = 0; index < count; index++) samples.push(await run());
  return samples;
}

/** The guide is text, a writer answers with the version it saved. All else is an error. */
const succeeded = (content: string): boolean =>
  content.startsWith('{')
    ? at(JSON.parse(content), 'version') !== undefined
    : content.startsWith('Files: the entry is index.html.');

/** From the model's answer, which calls the tools, to its next request, which has their results. */
async function batch(harness: Harness, agent: string, tools: ToolUse[]): Promise<number> {
  harness.provider.clear();
  harness.timeline.clear();
  const run = new Case(harness);
  const answer = new Gate();
  run.script('main', { tools, wait: answer }, { text: ['Done'] });
  const chat = new Chat(harness);
  /** Nobody follows the run, so that no call waits for a display. */
  await chat.post('/api/agents/chat/agents', chat.turn(agent, 'Go'));
  await harness.timeline.reached('provider', MODELS.main, 1, 60_000);
  const ms = await timed(() => {
    answer.open();
    return harness.timeline.reached('provider', MODELS.main, 2, 120_000);
  });
  const failed = harness.provider.attempts[1].messages
    .filter((message) => at(message, 'role') === 'tool')
    .map((message) => String(at(message, 'content')))
    .find((content) => !succeeded(content));
  if (failed !== undefined) throw new Error(`A call failed: ${failed}`);
  while (!(await chat.idle())) await new Promise((resolve) => setTimeout(resolve, 20));
  return ms;
}

/** Requests the artifact address, which is found by its host name. */
function load(harness: Harness, address: string): Promise<{ status: number; body: string }> {
  const url = new URL(address);
  const { hostname, port } = new URL(harness.server.origin);
  return new Promise((resolve, reject) => {
    const options = { hostname, port, path: url.pathname, headers: { Host: url.host } };
    http
      .get(options, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (part) => (body += part));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });
}

async function measureServer(queryMs: number): Promise<void> {
  const harness = new Harness({ exhibits: true, shown: true, queryMs });
  await harness.start();
  try {
    const { owner, client } = harness;
    const agent = await new Case(harness).agent('main', { tools: ['artifact_tools'] });
    const save = async (files: { path: string; content: string }[]) =>
      text(
        await client.expect('/api/artifacts', {
          token: owner.token,
          body: { title: 'Report', kind: 'html', files },
        }),
        'artifact',
        'artifactId',
      );
    const create = (): ToolUse => ({
      name: 'create_artifact',
      args: { title: 'Report', kind: 'html', files: [{ path: 'index.html', content: page('A') }] },
    });
    const guide = (): ToolUse => ({ name: 'artifact_guide', args: { topic: 'html' } });
    await batch(harness, agent, [create()]);

    const rows: Record<string, object> = {};
    for (const count of PARALLEL) {
      const times = (tool: () => ToolUse) => Array.from({ length: count }, tool);
      const idle = await repeat(() => batch(harness, agent, times(guide)));
      rows[`${count} x artifact_guide (what the run itself takes)`] = summary(idle);
      rows[`${count} x create_artifact`] = summary(
        await repeat(() => batch(harness, agent, times(create))),
      );
      rows[`${count} x update_artifact`] = summary(
        await repeat(async () => {
          const ids = await Promise.all(
            Array.from({ length: count }, () => save([{ path: 'index.html', content: page('A') }])),
          );
          const edits = [{ path: 'index.html', old_text: '<h1>A', new_text: '<h1>B' }];
          return batch(
            harness,
            agent,
            ids.map((artifact_id) => ({
              name: 'update_artifact',
              args: { artifact_id, base_version: 1, edits },
            })),
          );
        }),
      );
    }

    const parts = Array.from({ length: FILES }, (_, index) => `part-${index}.js`);
    const opening: number[] = [];
    const content: number[] = [];
    for (let index = 0; index < RUNS; index++) {
      const id = await save([
        { path: 'index.html', content: page('A') },
        ...parts.map((path, number) => ({ path, content: `${script(2 * KB)}// ${number}` })),
      ]);
      const start = performance.now();
      const view = await client.expect(`/api/artifacts/${id}/versions/1/view`, {
        token: owner.token,
      });
      const address = text(view, 'url');
      const outer = await load(harness, address);
      if (outer.status !== 200) throw new Error(`The view answered ${outer.status}`);
      opening.push(performance.now() - start);
      const entry = /data-src="([^"]+)"/.exec(outer.body)?.[1];
      if (!entry) throw new Error('The view names no artifact');
      const root = new URL('.', new URL(entry, address)).href;
      content.push(
        await timed(async () => {
          const answers = await Promise.all(parts.map((path) => load(harness, root + path)));
          const missing = answers.filter(({ status }) => status !== 200).length;
          if (missing > 0) throw new Error(`${missing} files of ${root} did not load`);
        }),
      );
    }
    rows['open: address and outer page'] = summary(opening);
    rows[`open: ${FILES} files at once`] = summary(content);
    /** A timer can take longer than it is set to: on Windows, 5 ms are usually 15.6. */
    const sleep = () => new Promise((resolve) => setTimeout(resolve, queryMs));
    const added = queryMs ? (await timed(() => repeat(() => timed(sleep), 50))) / 50 : 0;
    console.log(`\nWith ${added.toFixed(1)} ms added to each query`);
    console.table(rows);
  } finally {
    await harness.stop();
  }
}

async function measureChecker(): Promise<void> {
  const job = (bytes: number): Job => ({
    files: [{ path: 'app.js', content: script(bytes) }],
    edits: [],
    sources: new Map(),
    fileSize: 2 * KB * KB,
  });
  const edited: Job = {
    files: [],
    fileSize: 2 * KB * KB,
    sources: new Map([['app.js', `${script(500 * KB)}\nconst last = 1;\n`]]),
    edits: [{ path: 'app.js', old_text: 'const last = 1;', new_text: 'const last = 2;' }],
  };
  const check = (checker: Checker, input: Job) =>
    timed(async () => {
      const result = await checker.run(input);
      if (!result.ok) throw new Error(`The check answered ${JSON.stringify(result.error)}`);
    });
  const fresh = await repeat(async () => {
    const checker = createDraftChecker(draftWorkerPath());
    const ms = await check(checker, job(KB));
    await checker.close();
    return ms;
  });
  const checker = createDraftChecker(draftWorkerPath());
  await check(checker, job(KB));
  const rows = {
    'first check, with the start of its process': summary(fresh),
    '1 KB of script': summary(await repeat(() => check(checker, job(KB)))),
    '512 KB of script, the most that is parsed': summary(
      await repeat(() => check(checker, job(512 * KB))),
    ),
    'an edit in 500 KB of script': summary(await repeat(() => check(checker, edited))),
  };
  await checker.close();
  console.log('\nThe process that checks a change');
  console.table(rows);
}

/** The process of a check does not keep this one alive. */
setInterval(() => {}, 60_000);
await measureChecker();
for (const delay of DELAYS_MS) await measureServer(delay);
process.exit(0);
