// The store encrypts tokens with a key read when its crypto module loads, so it is set first.
process.env.CREDS_KEY = process.env.CREDS_KEY ?? 'c'.repeat(64);
process.env.CREDS_IV = process.env.CREDS_IV ?? 'd'.repeat(32);

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Connections, HeldCredentials } from '@librechat/data-schemas';
import type { Subscription } from 'librechat-data-provider';
import type { AgentTriggerDeliveryReceipt } from '~/agents/triggers/service';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { EventSettings } from '../settings';
import {
  commentCreated,
  issueCreated,
  appRevoked,
  APP_USER,
  CLIENT,
  MEMBER,
  SECRET,
  SENT_AT,
  WORKSPACE,
  signed,
  member,
} from './fixtures.helper';
import type { createProviders as CreateProviders } from '../providers';
import type { createReceive as CreateReceive } from '../receive';
import type { createRenewer as CreateRenewer } from '../renew';

/** Loaded once the key is set: every module here reaches the store's crypto at load. */
let data: typeof import('@librechat/data-schemas');
let createProviders: typeof CreateProviders;
let createReceive: typeof CreateReceive;
let createRenewer: typeof CreateRenewer;

const DB_SETUP_TIMEOUT_MS = 60_000;
const ACCESS = `lin_oauth_${'a'.repeat(40)}`;
const REFRESH = `lin_refresh_${'r'.repeat(40)}`;
const GUEST = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

let server: MongoMemoryServer;
let connections: Connections;
let connectionId: string;

/**
 * A fake Linear, answered by what is asked rather than in order: the token endpoint issues a
 * new pair for the refresh token it was given, `Member` says whether a user is a full member,
 * and `Identify` answers for the workspace while its token is accepted.
 */
function linearHost(options: { revoked?: boolean; refused?: string[]; lose?: number } = {}) {
  const refreshed: string[] = [];
  let issued = 0;
  /** How many refresh requests are still to fail with no answer that says what happened. */
  let losing = options.lose ?? 0;
  const fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    if (url.endsWith('/oauth/token')) {
      const refresh = new URLSearchParams(body).get('refresh_token') ?? '';
      refreshed.push(refresh);
      if (losing > 0) {
        losing -= 1;
        return Response.json({}, { status: 503 });
      }
      if (options.refused?.includes(refresh)) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      issued += 1;
      return Response.json({
        access_token: `lin_oauth_${String(issued).repeat(40)}`,
        refresh_token: `lin_refresh_${String(issued).repeat(40)}`,
        token_type: 'Bearer',
        expires_in: 86_399,
        scope: 'read write',
      });
    }
    const { query, variables } = JSON.parse(body) as {
      query: string;
      variables: Record<string, string>;
    };
    if (options.revoked) {
      return Response.json({}, { status: 401 });
    }
    if (query.startsWith('query Member')) {
      const guest = variables.id === GUEST;
      return Response.json({
        data: { user: { id: variables.id, active: true, guest, app: false } },
      });
    }
    if (query.startsWith('query Identify')) {
      return Response.json({
        data: {
          viewer: { id: APP_USER, app: true, organization: { id: WORKSPACE, name: 'Example' } },
        },
      });
    }
    return Response.json({}, { status: 500 });
  });
  return { fetch, refreshed };
}

const settings = (): EventSettings => ({
  limits: { excerpt: 2000, fanout: 10 },
  maxBodyBytes: 1_048_576,
  github: null,
  linear: {
    secret: SECRET,
    toleranceMs: 60_000,
    timeoutMs: 10_000,
    paused: 10_000,
    accessTtlMs: 300_000,
    client: {
      id: CLIENT,
      secret: 'client-secret-for-specs',
      redirect: 'https://chat.example.com/events/connect/linear',
    },
  },
  webhook: null,
  window: { defaultMs: 0, maxMs: 300_000 },
  watch: { max: 5, ttlMs: 14 * 24 * 60 * 60 * 1000 },
});

const subscription = (overrides: Partial<Subscription> = {}): Subscription => ({
  id: 'sub_issues',
  user: 'user_owner',
  connection: connectionId,
  agentId: 'agent_triage',
  events: ['linear.issue.create', 'linear.comment.create'],
  target: 'new',
  prompt: 'Triage this issue.',
  actors: 'write',
  bots: false,
  enabled: true,
  watch: false,
  revision: 1,
  ...overrides,
});

const held = (overrides: Partial<HeldCredentials> = {}): HeldCredentials => ({
  access: ACCESS,
  refresh: REFRESH,
  /** Inside the next four 15-minute passes, so the first pass renews it. */
  expiresAt: new Date(SENT_AT + 1_800_000),
  scopes: ['read', 'write'],
  user: APP_USER,
  ...overrides,
});

function receiver(host: ReturnType<typeof linearHost>, listening = [subscription()]) {
  const enqueue = jest.fn(
    async (envelope: AgentTriggerEnvelope): Promise<AgentTriggerDeliveryReceipt> => ({
      id: envelope.deliveryId,
      deliveryKey: envelope.deliveryId,
      status: 'pending',
      availableAt: new Date(0),
      replayed: false,
    }),
  );
  const receive = createReceive({
    connections,
    match: jest.fn(async () => listening),
    enqueue,
    providers: createProviders({ fetch: host.fetch, credentials: connections, now: () => SENT_AT }),
    now: () => SENT_AT,
  });
  return { receive, enqueue };
}

beforeAll(async () => {
  data = await import('@librechat/data-schemas');
  ({ createProviders } = await import('../providers'));
  ({ createReceive } = await import('../receive'));
  ({ createRenewer } = await import('../renew'));
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  if (mongoose.models.AgentEventConnection) mongoose.deleteModel('AgentEventConnection');
  connections = data.createConnections(mongoose);
  await data.runAsSystem(() => mongoose.models.AgentEventConnection.deleteMany({}));
  const bound = await connections.bind({
    provider: 'linear',
    installation: WORKSPACE,
    account: { id: WORKSPACE, name: 'Example workspace' },
    createdBy: 'user_owner',
  });
  if (!bound.ok) throw new Error('bind refused');
  connectionId = bound.value.id;
  await connections.grant(connectionId, held());
});

describe('who may start a run in a Linear workspace', () => {
  it('lets a full member start one under a subscription that asks for write access', async () => {
    const host = linearHost();
    const { receive, enqueue } = receiver(host);
    const result = await receive(settings(), 'linear', signed(issueCreated()));
    expect(result.body).toMatchObject({ code: 'routed', enqueued: 1 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const asked = host.fetch.mock.calls.find(([, init]) =>
      String(init?.body ?? '').includes('query Member'),
    );
    expect(String(asked?.[1]?.headers && JSON.stringify(asked[1].headers))).toContain(ACCESS);
  });

  it('starts nothing for a guest', async () => {
    const host = linearHost();
    const { receive, enqueue } = receiver(host);
    const byGuest = issueCreated({}, { actor: member(GUEST, 'Example Guest') });
    const result = await receive(settings(), 'linear', signed(byGuest));
    expect(result.body).toMatchObject({ enqueued: 0, skipped: { actor: 1 } });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    [300_000, 1],
    [0, 2],
  ])(
    "reuses Linear's answer on a member for the deployment's %s ms (%s questions for two events)",
    async (accessTtlMs, questions) => {
      const host = linearHost();
      const { receive, enqueue } = receiver(host);
      const set = { ...settings(), linear: { ...settings().linear!, accessTtlMs } };
      await receive(set, 'linear', signed(issueCreated()));
      await receive(set, 'linear', signed(commentCreated({ userId: MEMBER })));
      expect(enqueue).toHaveBeenCalledTimes(2);
      const asked = host.fetch.mock.calls.filter(([, init]) =>
        String(init?.body ?? '').includes('query Member'),
      );
      expect(asked).toHaveLength(questions);
    },
  );

  it('stops reusing answers once the deployment sets their lifetime to 0', async () => {
    const host = linearHost();
    const { receive } = receiver(host);
    const questions = () =>
      host.fetch.mock.calls.filter(([, init]) => String(init?.body ?? '').includes('query Member'))
        .length;
    await receive(settings(), 'linear', signed(issueCreated()));
    expect(questions()).toBe(1);
    const off = { ...settings(), linear: { ...settings().linear!, accessTtlMs: 0 } };
    await receive(off, 'linear', signed(commentCreated({ userId: MEMBER })));
    expect(questions()).toBe(2);
  });

  it("drops the app's own comment before any subscription is matched, even one that lets bots in", async () => {
    const host = linearHost();
    const { receive, enqueue } = receiver(host, [subscription({ actors: 'any', bots: true })]);
    const asApp = commentCreated({ userId: APP_USER }, { actor: member(APP_USER, 'Agent') });
    expect((await receive(settings(), 'linear', signed(asApp))).body).toMatchObject({
      enqueued: 0,
      skipped: { own: 1 },
    });
    const written = commentCreated({ userId: APP_USER });
    expect((await receive(settings(), 'linear', signed(written))).body).toMatchObject({
      skipped: { own: 1 },
    });
    expect(enqueue).not.toHaveBeenCalled();
    const other = commentCreated({ userId: MEMBER });
    expect((await receive(settings(), 'linear', signed(other))).body).toMatchObject({
      enqueued: 1,
    });
  });
});

describe('an install change in a Linear workspace', () => {
  it('removes the connection when Linear no longer accepts its token', async () => {
    const { receive } = receiver(linearHost({ revoked: true }));
    const result = await receive(settings(), 'linear', signed(appRevoked()));
    expect(result).toEqual({ status: 200, body: { code: 'installation', state: 'removed' } });
    expect(await connections.resolve({ id: connectionId })).toBeNull();
  });

  it('keeps the connection and its refresh token when the access token has only lapsed', async () => {
    await connections.grant(connectionId, held({ expiresAt: new Date(SENT_AT - 60_000) }));
    const host = linearHost({ revoked: true });
    const { receive } = receiver(host);
    const result = await receive(settings(), 'linear', signed(appRevoked()));
    expect(result.status).toBe(503);
    expect(host.fetch).not.toHaveBeenCalled();
    expect((await connections.resolve({ id: connectionId }))?.status).toBe('active');
    expect((await connections.credentials({ id: connectionId }))?.refresh).toBe(REFRESH);
  });

  it('keeps the connection active while Linear still answers for the workspace', async () => {
    const { receive } = receiver(linearHost());
    const result = await receive(settings(), 'linear', signed(appRevoked()));
    expect(result.body).toEqual({ code: 'installation', state: 'active' });
    expect((await connections.resolve({ id: connectionId }))?.status).toBe('active');
  });
});

describe("renewing a Linear workspace's tokens", () => {
  const INTERVAL = 900_000;
  let clock = SENT_AT;
  /** The waits a renewal asked for within one call; none is really waited. */
  let slept: number[] = [];
  beforeEach(() => {
    clock = SENT_AT;
    slept = [];
  });

  const renewer = (
    host: ReturnType<typeof linearHost>,
    leads: boolean | (() => boolean) = true,
    maxPerPass?: number,
  ) =>
    createRenewer({
      getAppConfig: async () => ({
        endpoints: {
          agents: {
            events: {
              enabled: true,
              linear: {
                webhookSecret: '${LINEAR_SECRET}',
                clientId: '${LINEAR_ID}',
                clientSecret: '${LINEAR_CLIENT}',
              },
              ...(maxPerPass != null && { renew: { maxPerPass } }),
            },
          },
        },
      }),
      env: { LINEAR_SECRET: SECRET, LINEAR_ID: CLIENT, LINEAR_CLIENT: 'client-secret-for-specs' },
      providers: createProviders({
        fetch: host.fetch,
        credentials: connections,
        now: () => clock,
        sleep: async (ms) => {
          slept.push(ms);
        },
      }),
      leads: async () => (typeof leads === 'function' ? leads() : leads),
      now: () => clock,
    });

  /** A second workspace on the deployment, holding its own tokens. */
  async function another(workspace: string, tokens: HeldCredentials): Promise<string> {
    const bound = await connections.bind({
      provider: 'linear',
      installation: workspace,
      account: { id: workspace, name: 'Another workspace' },
      createdBy: 'user_owner',
    });
    if (!bound.ok) throw new Error('bind refused');
    await connections.grant(bound.value.id, tokens);
    return bound.value.id;
  }

  it('spends the refresh token once though two passes run at once, and saves the new pair', async () => {
    const host = linearHost();
    const job = renewer(host);
    const [first, second] = await Promise.all([job.pass(), job.pass()]);
    expect(host.refreshed).toEqual([REFRESH]);
    expect(first.renewed + second.renewed).toBeGreaterThanOrEqual(1);
    const now = await connections.credentials({ id: connectionId });
    expect(now?.refresh).toBe(`lin_refresh_${'1'.repeat(40)}`);
    expect(now?.user).toBe(APP_USER);
  });

  it('renews nothing on a replica that does not lead', async () => {
    const host = linearHost();
    expect(await renewer(host, false).pass()).toEqual({ renewed: 0, failed: 0, end: 'follower' });
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('leaves a token that lapses later than the next few passes', async () => {
    await connections.grant(connectionId, held({ expiresAt: new Date(SENT_AT + 86_400_000) }));
    const host = linearHost();
    expect(await renewer(host).pass()).toEqual({ renewed: 0, failed: 0, end: 'done' });
    expect(host.refreshed).toEqual([]);
  });

  it('counts a refused renewal as failed and keeps the tokens it had', async () => {
    const host = linearHost({ refused: [REFRESH] });
    expect(await renewer(host).pass()).toMatchObject({ renewed: 0, failed: 1 });
    expect((await connections.credentials({ id: connectionId }))?.refresh).toBe(REFRESH);
  });

  it('builds its client with the request timeout and pause bound the deployment set', async () => {
    const app = await import('./app');
    const { openLinear } = await import('./source');
    const built = jest.spyOn(app, 'createLinearApp');
    const linear = { ...settings().linear!, timeoutMs: 4_000, paused: 250 };
    openLinear(linear, { fetch: linearHost().fetch, credentials: connections });
    expect(built).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 4_000, capacity: 250 }),
      expect.anything(),
    );
    built.mockRestore();
  });

  it('renews at most as many installs in one pass as the deployment set, soonest first', async () => {
    const later = `${REFRESH}_later`;
    const other = await another(
      'f3d2c1b0-0000-4000-8000-000000000001',
      held({ refresh: later, expiresAt: new Date(SENT_AT + 2_400_000) }),
    );
    const host = linearHost();
    const job = renewer(host, true, 1);
    expect(await job.pass()).toMatchObject({ renewed: 1, failed: 0 });
    expect(host.refreshed).toEqual([REFRESH]);
    expect(await job.pass()).toMatchObject({ renewed: 1, failed: 0 });
    expect(host.refreshed).toEqual([REFRESH, later]);
    expect((await connections.credentials({ id: other }))?.refresh).not.toBe(later);
  });

  it('skips a failing install on the next pass, so the one behind it is reached', async () => {
    // The failing install lapses soonest, over three passes out, and takes the one place.
    await connections.grant(connectionId, held({ expiresAt: new Date(SENT_AT + 3.5 * INTERVAL) }));
    const next = `${REFRESH}_next`;
    const other = await another(
      'f3d2c1b0-0000-4000-8000-000000000002',
      held({ refresh: next, expiresAt: new Date(SENT_AT + 3.8 * INTERVAL) }),
    );
    const host = linearHost({ refused: [REFRESH] });
    const job = renewer(host, true, 1);
    expect(await job.pass()).toMatchObject({ renewed: 0, failed: 1 });
    clock += INTERVAL;
    expect(await job.pass()).toMatchObject({ renewed: 1, failed: 0 });
    expect(host.refreshed).toEqual([REFRESH, next]);
    expect((await connections.credentials({ id: other }))?.refresh).not.toBe(next);
  });

  it('tries a failing install again on a pass before its token lapses', async () => {
    await connections.grant(connectionId, held({ expiresAt: new Date(SENT_AT + 2.5 * INTERVAL) }));
    const host = linearHost({ refused: [REFRESH] });
    const job = renewer(host);
    expect(await job.pass()).toMatchObject({ failed: 1 });
    clock += INTERVAL;
    expect(await job.pass()).toMatchObject({ failed: 0 });
    clock += INTERVAL;
    // Still half an interval before the token lapses.
    expect(await job.pass()).toMatchObject({ failed: 1 });
    expect(host.refreshed).toEqual([REFRESH, REFRESH]);
  });

  it('tries a token lapsing within one interval again at the very next pass', async () => {
    await connections.grant(connectionId, held({ expiresAt: new Date(SENT_AT + 0.5 * INTERVAL) }));
    const host = linearHost({ refused: [REFRESH] });
    const job = renewer(host);
    expect(await job.pass()).toMatchObject({ failed: 1 });
    // A second pass at the same time asks nothing; the one an interval later asks again.
    expect(await job.pass()).toMatchObject({ failed: 0 });
    clock += INTERVAL;
    expect(await job.pass()).toMatchObject({ failed: 1 });
    expect(host.refreshed).toEqual([REFRESH, REFRESH]);
  });

  describe('when Linear may have replaced the tokens but its answer was lost', () => {
    const MINUTE = 60_000;
    /** Lapses 3.9 passes out: chosen by the first pass, and a backoff would wait 30 minutes. */
    const lapses = () => new Date(SENT_AT + 3.9 * INTERVAL);

    it('asks again with the same refresh token within the call, and saves what it recovers', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ lose: 2 });
      const done = await renewer(host).pass();
      expect(done).toEqual({ renewed: 1, failed: 0, end: 'done' });
      expect(host.refreshed).toEqual([REFRESH, REFRESH, REFRESH]);
      expect(slept).toEqual([2_000, 5_000]);
      expect((await connections.credentials({ id: connectionId }))?.refresh).toBe(
        `lin_refresh_${'1'.repeat(40)}`,
      );
    });

    it('tries the same refresh token again minutes later, not passes later, and saves the recovery', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ lose: 3 });
      const job = renewer(host);
      const first = await job.pass();
      expect(first).toMatchObject({ renewed: 0, failed: 1 });
      expect(await job.wake()).toBe(5 * MINUTE);
      // A pass at the same moment asks nothing; the one the renewer runs five minutes on does.
      expect(await job.pass()).toMatchObject({ renewed: 0, failed: 0 });
      clock += 5 * MINUTE;
      expect(await job.pass()).toMatchObject({ renewed: 1, failed: 0 });
      expect(host.refreshed).toEqual([REFRESH, REFRESH, REFRESH, REFRESH]);
      expect((await connections.credentials({ id: connectionId }))?.refresh).toBe(
        `lin_refresh_${'1'.repeat(40)}`,
      );
    });

    it('still backs off from a refusal, with nothing to run sooner', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ refused: [REFRESH] });
      const job = renewer(host);
      const first = await job.pass();
      expect(first).toMatchObject({ renewed: 0, failed: 1 });
      expect(await job.wake()).toBe(INTERVAL);
      expect(slept).toEqual([]);
      clock += 5 * MINUTE;
      expect(await job.pass()).toMatchObject({ failed: 0 });
      expect(host.refreshed).toEqual([REFRESH]);
    });

    it('stops trying every few minutes once the window has passed, and backs off as for a refusal', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ lose: 1_000 });
      const job = renewer(host);
      // Tries at 0, 5, 10, 15 and 20 minutes are each followed by one five minutes on.
      for (let minute = 0; minute <= 20; minute += 5) {
        clock = SENT_AT + minute * MINUTE;
        expect(await job.pass()).toMatchObject({ failed: 1 });
        expect(await job.wake()).toBe(5 * MINUTE);
      }
      // At 25 minutes a try five minutes on would fall outside the 30 that Linear allows.
      clock = SENT_AT + 25 * MINUTE;
      const last = await job.pass();
      expect(last).toMatchObject({ failed: 1 });
      expect(await job.wake()).toBe(INTERVAL);
      const asked = host.refreshed.length;
      clock = SENT_AT + 30 * MINUTE;
      expect(await job.pass()).toMatchObject({ renewed: 0, failed: 0 });
      expect(host.refreshed).toHaveLength(asked);
      // The backoff still ends an interval before the token lapses, where the token is asked
      // again: Linear refuses it if it had replaced the tokens, and honours it if it had not.
      clock = lapses().getTime() - INTERVAL;
      expect(await job.pass()).toMatchObject({ failed: 1 });
      expect(host.refreshed.length).toBeGreaterThan(asked);
    });

    it("keeps a lost answer's deadline across a restart, and recovers inside the window", async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ lose: 3 });
      expect(await renewer(host).pass()).toMatchObject({ failed: 1 });
      // A new process over the same store, whose first pass comes four minutes in.
      clock += 4 * MINUTE;
      const restarted = renewer(host);
      expect(await restarted.pass()).toMatchObject({ renewed: 0, failed: 0 });
      expect(await restarted.wake()).toBe(MINUTE);
      clock += MINUTE;
      expect(await restarted.pass()).toMatchObject({ renewed: 1, failed: 0 });
      expect(host.refreshed).toEqual([REFRESH, REFRESH, REFRESH, REFRESH]);
    });

    it("hands a lost answer's deadline to the replica that comes to lead", async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ lose: 3 });
      let leader = 'a';
      const a = renewer(host, () => leader === 'a');
      const b = renewer(host, () => leader === 'b');
      expect(await a.pass()).toMatchObject({ failed: 1 });
      // B does not lead: it wakes half a minute after the stored deadline, not an interval on.
      expect(await b.pass()).toEqual({ renewed: 0, failed: 0, end: 'follower' });
      expect(await b.wake()).toBe(5 * MINUTE + 30_000);
      // A stops leading before then; at B's wake, B leads and recovers inside the window.
      leader = 'b';
      clock += 5 * MINUTE + 30_000;
      expect(await b.pass()).toMatchObject({ renewed: 1, failed: 0 });
      expect(host.refreshed).toEqual([REFRESH, REFRESH, REFRESH, REFRESH]);
      // The former leader spends nothing, and keeps no short timer.
      expect(await a.pass()).toEqual({ renewed: 0, failed: 0, end: 'follower' });
      expect(await a.wake()).toBe(INTERVAL);
      expect(host.refreshed).toHaveLength(4);
    });

    it('arms no short timer on a replica that does not lead while a deadline is overdue', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const host = linearHost({ lose: 3 });
      let leading = true;
      const job = renewer(host, () => leading);
      expect(await job.pass()).toMatchObject({ failed: 1 });
      leading = false;
      clock += 6 * MINUTE;
      expect(await job.wake()).toBe(INTERVAL);
      leading = true;
      expect(await job.wake()).toBe(30_000);
    });

    it('spends no more refresh tokens once the replica stops leading during a pass', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const next = `${REFRESH}_next`;
      await another(
        'f3d2c1b0-0000-4000-8000-000000000020',
        held({ refresh: next, expiresAt: new Date(lapses().getTime() + 10_000) }),
      );
      const host = linearHost();
      let asked = 0;
      // Leads at the start of the pass and for the first install, then loses the lead.
      const job = renewer(host, () => {
        asked += 1;
        return asked <= 2;
      });
      expect(await job.pass()).toMatchObject({ renewed: 1, failed: 0 });
      expect(host.refreshed).toEqual([REFRESH]);
    });

    it('asks no more installs in a pass after three lost in a row, leaving the rest unspent', async () => {
      await connections.grant(connectionId, held({ expiresAt: lapses() }));
      const others = ['2', '3', '4'].map((n) => `${REFRESH}_${n}`);
      for (const [index, refresh] of others.entries()) {
        await another(
          `f3d2c1b0-0000-4000-8000-00000000001${index}`,
          held({ refresh, expiresAt: new Date(lapses().getTime() + (index + 1) * 10_000) }),
        );
      }
      const host = linearHost({ lose: 1_000 });
      const job = renewer(host);
      expect(await job.pass()).toMatchObject({ renewed: 0, failed: 3 });
      // Only the first is asked again within the call; the fourth is not asked at all.
      expect(host.refreshed).toEqual([REFRESH, REFRESH, REFRESH, others[0], others[1]]);
      expect(slept).toEqual([2_000, 5_000]);
      expect(await job.pass()).toMatchObject({ failed: 1 });
      expect(host.refreshed.slice(5)).toEqual([others[2], others[2], others[2]]);
    });
  });
});

describe('when a failed renewal is tried again', () => {
  const INTERVAL = 900_000;
  const NOW = SENT_AT;
  const far = new Date(NOW + 100 * INTERVAL);
  let retryTime: typeof import('./source').retryTime;

  beforeAll(async () => {
    ({ retryTime } = await import('./source'));
  });

  it('waits two passes after the first failure and doubles the wait up to 32', () => {
    const waits = [1, 2, 3, 4, 5, 6, 9].map(
      (failures) => (retryTime(NOW, INTERVAL, failures, far).getTime() - NOW) / INTERVAL,
    );
    expect(waits).toEqual([2, 4, 8, 16, 32, 32, 32]);
  });

  it('ends the wait an interval before the token lapses', () => {
    const lapses = new Date(NOW + 3 * INTERVAL);
    expect(retryTime(NOW, INTERVAL, 2, lapses)).toEqual(new Date(NOW + 2 * INTERVAL));
  });

  it('asks at the next pass, not this one, for a token lapsing within the interval', () => {
    const lapses = new Date(NOW + INTERVAL / 2);
    expect(retryTime(NOW, INTERVAL, 1, lapses)).toEqual(new Date(NOW + 1));
  });

  it('keeps growing once the token has lapsed, since a renewal can still succeed', () => {
    const lapsed = new Date(NOW - INTERVAL);
    expect(retryTime(NOW, INTERVAL, 3, lapsed)).toEqual(new Date(NOW + 8 * INTERVAL));
  });
});
