import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { arrived } from './remote.mts';
import { HOSTED } from './server.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Tool access that its owner gave an automation runs out, and their next sign-in renews it. The
 * tool is on a server that answers only with the owner's stored sign-in to it. With
 * `npm run e2e:golden:host` the run is in another process, which reads the renewed access itself
 * and asks the web process for that sign-in.
 */
const harness = setup({ stored: true, redis: true, granted: true });
const chat = new Chat(harness);
const { client, mcp, provider } = harness;

const HOUR = 3_600_000;
const LIFETIME = 168;
const TOOL = 'echo_mcp_renewed';
const EVENTS = '/api/agents/events';

const call = (path: string, body?: Json, method?: string) =>
  client.expect(path, { token: harness.owner.token, body, method });

async function until<T>(read: () => Promise<T | undefined>, what: () => unknown): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(what())}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Allows an automation every tool of its agent, as its owner does in the form. */
async function allow(path: string): Promise<void> {
  const view = await call(path);
  const whole = at(view, 'offer', 'everything') === true;
  const given = await call(path, {
    offerDigest: text(view, 'offer', 'digest'),
    expectedRevision: at(view, 'revision'),
    lifetimeHours: LIFETIME,
    allow: {},
    ...(whole ? { everything: true } : { tools: at(view, 'tools', 'offered') }),
  });
  assert.equal(at(given, 'state'), 'active');
}

/** Moves the access back in time, so that it ended an hour ago. */
async function expire(collection: string, field: string, id: string): Promise<void> {
  const by = -(LIFETIME + 1) * HOUR;
  const back = (path: string) => ({ $add: [path, by] });
  const times = (path: string) => ({
    grantedAtMs: back(`${path}.grantedAtMs`),
    absoluteExpiresAtMs: back(`${path}.absoluteExpiresAtMs`),
  });
  const consents = {
    $map: {
      input: { $ifNull: [`$${field}.consents`, []] },
      in: { $mergeObjects: ['$$this', times('$$this')] },
    },
  };
  const { modifiedCount } = await harness.store.db
    .collection(collection)
    .updateOne({ id }, [
      { $set: { [field]: { $mergeObjects: [`$${field}`, times(`$${field}`), { consents }] } } },
    ]);
  assert.equal(modifiedCount, 1);
}

/** The owner signs in, which is answered before anything is renewed. */
async function signIn(path: string): Promise<void> {
  const body = { email: 'golden@example.com', password: 'golden-password' };
  await client.expect('/api/auth/login', { body });
  let view: unknown;
  await until(
    async () => {
      view = await call(path);
      return at(view, 'state') === 'active' ? true : undefined;
    },
    () => view,
  );
}

/** Forgets the runs before. */
function clear(...turns: Parameters<Case['script']>[1][]): void {
  mcp.clear();
  provider.clear();
  new Case(harness).script('main', ...turns);
}

/** Starts the other process anew: with no connection open, a run has to ask for the sign-in. */
async function forget(): Promise<void> {
  if (!HOSTED) return;
  await harness.server.killHost();
  await harness.server.startHost();
}

const uses = (value: string) => [{ tools: [{ name: TOOL, args: { value } }] }, { text: ['Done'] }];

const called = () => mcp.toolCalls().map(({ args }) => args);

let agent = '';

test('the owner signs in to the server in a chat', async () => {
  agent = await new Case(harness).agent('renewal', { tools: [TOOL] });
  clear(...uses('chat'));
  const stream = await chat.follow(await chat.start(chat.turn(agent, 'Use the tool')));
  await arrived(stream, '/authorize');
  const link = /http[^"]*\/authorize[^"]*/.exec(JSON.stringify(stream.frames))?.[0] ?? '';
  await chat.signIn('/api/mcp/renewed', link);
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  assert.deepEqual(called(), [{ value: 'chat' }]);
});

test('a schedule that stopped as its tool access ran out uses its tools again', async () => {
  const created = await call('/api/schedules', {
    name: 'Golden renewal',
    prompt: 'What is new?',
    agent_id: agent,
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'America/New_York',
    target: 'new',
    enabled: true,
    /* It stops when it may not use a server, in place of running without it. */
    mcpStrict: true,
    clientRequestId: 'golden-renewal',
  });
  const id = text(created, 'id');
  const consent = `/api/schedules/${id}/mcp-consent`;
  await allow(consent);

  /** Makes it due, and waits for a run that is over. */
  const fire = async (): Promise<unknown> => {
    const due = { $set: { nextRunAt: new Date(Date.now() - 1_000) }, $unset: { lastRun: '' } };
    await harness.store.db.collection('schedules').updateOne({ id }, due);
    await fetch(harness.server.tick, { method: 'POST' });
    let schedule: unknown;
    return until(
      async () => {
        schedule = await call(`/api/schedules/${id}`);
        const status = at(schedule, 'lastRun', 'status');
        return status === undefined || status === 'started' ? undefined : schedule;
      },
      () => schedule,
    );
  };

  await expire('schedules', 'mcpConsent', id);
  clear();
  const stopped = await fire();
  assert.equal(at(stopped, 'enabled'), false, JSON.stringify(stopped));
  assert.equal(at(stopped, 'disabledReason'), 'mcp_reauth_required');
  assert.match(JSON.stringify(at(stopped, 'lastRun')), /consent_expired/);
  assert.deepEqual(called(), []);

  await signIn(consent);
  await forget();
  clear(...uses('schedule'));
  const done = await fire();
  assert.equal(at(done, 'lastRun', 'status'), 'success', JSON.stringify(done));
  assert.equal(at(done, 'enabled'), true);
  assert.deepEqual(called(), [{ value: 'schedule' }]);
});

test('so does an event subscription', async () => {
  const added = await call(`${EVENTS}/setup/sources`, { name: 'Golden source' });
  const connection = text(added, 'source', 'id');
  const secret = Buffer.from(text(added, 'secret').replace(/^whsec_/, ''), 'base64');
  const created = await call(`${EVENTS}/subscriptions`, {
    connection,
    agentId: agent,
    events: ['webhook.received'],
    prompt: 'What is new?',
    actors: 'any',
    group: { by: 'event' },
  });
  const id = text(created, 'id');
  const grant = `${EVENTS}/subscriptions/${id}/grant`;
  await allow(grant);

  let last = '';
  /** Sends a signed event, and waits for the run it starts. */
  const send = async (key: string): Promise<unknown> => {
    const body = { type: 'golden.ready', data: { item: 7 } };
    const sentAt = String(Math.floor(Date.now() / 1000));
    const signed = createHmac('sha256', secret)
      .update(`${key}.${sentAt}.${JSON.stringify(body)}`)
      .digest('base64');
    await client.expect(`${EVENTS}/in/webhook/${connection}`, {
      body,
      headers: {
        'webhook-id': key,
        'webhook-timestamp': sentAt,
        'webhook-signature': `v1,${signed}`,
      },
    });
    let runs: unknown;
    return until(
      async () => {
        runs = await call(`${EVENTS}/subscriptions/${id}/runs`);
        const run = at(runs, 'runs', 0);
        const status = at(run, 'status');
        if (typeof status !== 'string' || ['queued', 'started', 'running'].includes(status)) return;
        /* The newest comes first, and is the one before until this event has started its own. */
        if (at(run, 'key') === last) return;
        last = text(run, 'key');
        return run;
      },
      () => runs,
    );
  };

  await expire('agenteventsubscriptions', 'grant', id);
  clear({ text: ['No tools'] });
  const without = await send('golden-1');
  assert.deepEqual(called(), [], JSON.stringify(without));

  await signIn(grant);
  await forget();
  clear(...uses('event'));
  const run = await send('golden-2');
  await harness.store.settled(() => chat.idle());
  assert.deepEqual(called(), [{ value: 'event' }], JSON.stringify(run));
});
