import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Document } from 'mongodb';
import type { Json } from './json.mts';
import type { Turn } from './provider.mts';
import type { Setup } from './server.mts';
import { auditUsage, byAttempt, Store } from './store.mts';
import { MODELS, NATIVE, PROVIDER, THINKING } from './config.mts';
import { Normalizer, settleOrder } from './normalize.mts';
import { Provider } from './provider.mts';
import { Partner } from './partner.mts';
import { Timeline } from './timeline.mts';
import { Machine } from './machine.mts';
import { Client } from './client.mts';
import { Search } from './search.mts';
import { Identity } from './idp.mts';
import { HOSTED, Server } from './server.mts';
import { countFenced, eitherFirst, settle as timeless } from './redis.mts';
import { text } from './json.mts';
import { Code } from './code.mts';
import { Mcp } from './mcp.mts';

const RECORDINGS = path.join(import.meta.dirname, 'recordings');
export const UPDATE = process.env.GOLDEN_UPDATE === 'true';

export type Model = keyof typeof MODELS;

/** The endpoints of the models that the usual one does not serve. */
const ENDPOINTS: Partial<Record<Model, string>> = { native: NATIVE, thinker: THINKING };

/** One account, its session and its API key, shared by the cases of a file. */
interface Owner {
  id: string;
  token: string;
  key: string;
}

/** The server, what it talks to and who calls it; started once per test file. */
export class Harness {
  readonly timeline = new Timeline();
  readonly provider = new Provider(this.timeline);
  readonly mcp = new Mcp(this.timeline);
  readonly code = new Code();
  readonly search = new Search();
  readonly machine = new Machine();
  readonly partner = new Partner();
  readonly identity = new Identity();
  readonly server: Server;
  readonly client = new Client(() => this.server.origin, this.timeline);
  private stored: Store | undefined;
  private account: Owner | undefined;
  private urls: Parameters<Server['start']>[0] = { provider: '', mcp: '' };
  private setup: Setup;

  constructor(setup: Setup = {}) {
    this.setup = setup;
    this.server = new Server(setup);
  }

  get store(): Store {
    if (!this.stored) throw new Error('The harness has not started');
    return this.stored;
  }

  get owner(): Owner {
    if (!this.account) throw new Error('The harness has not started');
    return this.account;
  }

  async start(): Promise<void> {
    this.urls = {
      provider: await this.provider.start(),
      mcp: await this.mcp.start(),
      ...(this.setup.code && { code: await this.code.start() }),
      ...(this.setup.search && { search: await this.search.start() }),
      ...(this.setup.personal && { machine: await this.machine.start() }),
      ...(this.setup.limited && { partner: await this.partner.start() }),
      ...(this.setup.signIn && {
        identity: { issuer: await this.identity.start(), ca: this.identity.ca },
      }),
      ...(this.setup.stored && {
        service: { issuer: await this.identity.start(), ca: this.identity.ca },
      }),
    };
    await this.server.start(this.urls);
    this.stored = new Store(this.server.mongo);
    this.account = await this.register('golden');
  }

  /** Starts another server of the same installation, as behind a load balancer. */
  async beside(setup: Setup): Promise<{ server: Server; client: Client }> {
    const server = new Server(setup);
    await server.start(this.urls, this.server);
    return { server, client: new Client(() => server.origin, this.timeline) };
  }

  async stop(): Promise<void> {
    await this.stored?.stop();
    try {
      await this.server.stop();
    } finally {
      /* One that still listens keeps the file from ending, whatever has failed. */
      await Promise.all([
        this.provider.stop(),
        this.mcp.stop(),
        this.code.stop(),
        this.search.stop(),
        this.machine.stop(),
        this.partner.stop(),
        this.identity.stop(),
      ]);
    }
  }

  /** Creates an account with an API key of its own. */
  async register(username: string): Promise<Owner> {
    const email = `${username}@example.com`;
    const password = 'golden-password';
    await this.client.expect('/api/auth/register', {
      body: { name: 'Golden', username, email, password, confirm_password: password },
    });
    const session = await this.client.expect('/api/auth/login', { body: { email, password } });
    const token = text(session, 'token');
    const key = await this.client.expect('/api/api-keys', { token, body: { name: 'golden' } });
    return { token, key: text(key, 'key'), id: text(session, 'user', 'id') };
  }

  /** Has everything that calls the server do so as this person, and returns who did before. */
  become(person: Owner): Owner {
    const last = this.owner;
    this.account = person;
    return last;
  }

  /** A normalizer that knows the names every case shares. */
  normalizer(): Normalizer {
    const names = new Normalizer();
    names.name(this.owner.id, 'user');
    names.literal(this.server.origin, 'server');
    names.literal(encodeURIComponent(this.server.origin), 'server');
    names.literal(this.urls.provider, 'provider');
    names.literal(this.urls.mcp, 'mcp');
    return names;
  }
}

/** What a case saw from outside; the harness adds what the provider, MCP and MongoDB saw. */
export type Seen = Record<string, unknown>;

/** One case while it runs. */
export class Case {
  readonly names: Normalizer;
  private harness: Harness;

  constructor(harness: Harness) {
    this.harness = harness;
    this.names = harness.normalizer();
  }

  /** Queues the provider's answers for one model. */
  script(model: Model, ...turns: Turn[]): void {
    this.harness.provider.script(MODELS[model], ...turns);
  }

  /** Creates an agent through the app's own route and returns its id. */
  async agent(
    label: string,
    options: Json & { model?: Model } = {},
    token = this.harness.owner.token,
  ): Promise<string> {
    const { model = 'main', ...rest } = options;
    const created = await this.harness.client.expect('/api/agents', {
      token,
      body: {
        name: `Golden ${label}`,
        provider: ENDPOINTS[model] ?? PROVIDER,
        model: MODELS[model],
        model_parameters: {},
        ...rest,
      },
    });
    const id = text(created, 'id');
    this.names.name(id, `agent ${label}`);
    return id;
  }

  /** Changes an agent, for what can only refer to an agent that exists. */
  async change(id: string, fields: Json): Promise<void> {
    await this.harness.client.expect(`/api/agents/${id}`, {
      method: 'PATCH',
      token: this.harness.owner.token,
      body: fields,
    });
  }
}

export interface Options {
  /** Extra condition for the run to count as over. */
  done?: () => Promise<boolean>;
  /** Provider requests come from agents that run side by side, so they are sorted by model. */
  parallel?: boolean;
  /** Another file makes the recording; this one is only held to it. */
  compareOnly?: boolean;
  /** Applied to both sides, where this server's known differences would fail every case. */
  settle?: (recorded: unknown) => unknown;
}

/**
 * Declares one recorded case. `run` drives the entry point and returns what its caller saw. The
 * harness then waits for the run to settle, audits the spend records, adds what was stored, and
 * compares the whole with `recordings/<name>.json`.
 */
export function golden(
  harness: Harness,
  name: string,
  run: (current: Case) => Promise<Seen>,
  options: Options = {},
): void {
  test(name, { timeout: 120_000 }, async () => {
    const { provider, mcp, store, timeline } = harness;
    provider.clear();
    mcp.clear();
    const current = new Case(harness);
    await store.mark();
    timeline.clear();

    const seen = await run(current);
    await store.settled(async () => {
      const runs = await store.fresh('agentkeyruns');
      if (runs.some((row) => row.state === 'running')) return false;
      return (await options.done?.()) ?? true;
    });

    const transactions = await store.fresh('transactions');
    assert.deepEqual(provider.unscripted, [], 'the provider got a request no turn was written for');
    assert.deepEqual(
      provider.left(),
      [],
      `a scripted turn was never asked for; the caller saw ${JSON.stringify(seen).slice(0, 2000)}`,
    );
    assert.deepEqual(
      auditUsage(provider.attempts, transactions),
      [],
      'each provider attempt that reported usage has exactly one usage record',
    );

    const attempts = options.parallel
      ? [...provider.attempts].sort((a, b) => (a.model < b.model ? -1 : 1))
      : provider.attempts;
    const conversations = await store.fresh('conversations');
    const messages = await store.fresh('messages');
    // Check the storage-only marker separately from the recorded turn.
    for (const message of messages) {
      assert.equal(message.trashAware, true);
      delete message.trashAware;
    }
    checkSources([...conversations, ...messages]);
    const recorded = current.names.apply({
      caller: seen,
      provider: attempts,
      mcp: mcp.toolCalls(),
      stored: {
        conversations,
        messages,
        usage: byAttempt(transactions),
        keyRuns: await store.fresh('agentkeyruns'),
      },
    });
    const write = UPDATE && !options.compareOnly && !HOSTED;
    const settle = options.settle ?? (HOSTED ? withRedis : (value: unknown) => value);
    compare(name, options.parallel ? settleOrder(recorded) : recorded, { write, settle });
    if (HOSTED) compareFenced(name, [...conversations, ...messages]);
  });
}

/** A stored memory names the versions it was made from, by ids that differ in each run. */
function checkSources(rows: Document[]): void {
  for (const { contextAnchor = [], contextUpdates = [] } of rows) {
    for (const entry of [...contextAnchor, ...contextUpdates]) {
      if (entry.key !== 'memory') continue;
      assert.ok(entry.sources?.length > 0, 'a stored memory names its versions');
      delete entry.sources;
    }
  }
}

function compare(
  name: string,
  actual: unknown,
  { write, settle }: { write: boolean; settle: (recorded: unknown) => unknown },
): void {
  const file = path.join(RECORDINGS, `${name}.json`);
  if (write) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  assert.ok(fs.existsSync(file), `No recording for ${name}; run npm run e2e:golden:update`);
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(settle(actual), settle(recorded), `${name} changed`);
}

/** With a process of its own a run also has Redis, which the recordings were made without. */
const withRedis = (value: unknown): unknown => eitherFirst(timeless(value));

/** Compares with `recordings/redis.json` how many rows of a case note the run that owns them. */
function compareFenced(name: string, rows: unknown[]): void {
  const file = path.join(RECORDINGS, 'redis.json');
  const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const fenced = countFenced(rows);
  if (UPDATE) {
    const all = Object.entries({ ...recorded, [name]: fenced }).filter(([, count]) => count !== 0);
    all.sort(([a], [b]) => (a < b ? -1 : 1));
    fs.writeFileSync(file, `${JSON.stringify(Object.fromEntries(all), null, 2)}\n`);
    return;
  }
  assert.equal(fenced, recorded[name] ?? 0, `${name}: rows that note the run that owns them`);
}

/** Starts a harness for the file that calls it, and stops it after the last test. */
export function setup(options: Setup = {}): Harness {
  const harness = new Harness(options);
  before(() => harness.start(), { timeout: 240_000 });
  after(() => harness.stop(), { timeout: 60_000 });
  return harness;
}

/** As `setup`, with a second server of the same installation; `second` talks to that one. */
export function pair(
  options: Setup,
  { late = false } = {},
): { harness: Harness; second: Client; log: () => string; join: () => Promise<void> } {
  const harness = new Harness(options);
  let other: Server | undefined;
  const join = async () => {
    ({ server: other } = await harness.beside(options));
  };
  before(
    async () => {
      await harness.start();
      if (!late) await join();
    },
    { timeout: 400_000 },
  );
  after(
    async () => {
      try {
        await other?.stop();
      } finally {
        await harness.stop();
      }
    },
    { timeout: 60_000 },
  );
  const origin = () => {
    if (!other) throw new Error('The second server has not started');
    return other.origin;
  };
  const log = () => other?.tail() ?? '';
  return { harness, second: new Client(origin, harness.timeline), log, join };
}
