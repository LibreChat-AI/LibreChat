import { randomUUID } from 'node:crypto';
import { SUBSCRIBE, skillItem, AgentCapabilities } from 'librechat-data-provider';
import type {
  Watch,
  Connection,
  FollowAccess,
  Subscription,
  RunGrant,
  SubscriptionIdentity,
} from 'librechat-data-provider';
import type { AppConfig, RunGrantStorage, WatchDraft } from '@librechat/data-schemas';
import type { RunGrantService } from '~/agents/authority/service';
import type { SubscribeToolDeps } from './subscribe';
import type { ServerRequest } from '~/types';
import { createRunGrantService } from '~/agents/authority/service';
import { pinStorage } from '~/agents/authority/execution.helper';
import { createSubscribeCaller } from './subscribe';
import { createProviders } from './providers';

const USER = 'user_1';
const AGENT = 'agent_1';
const CHAT = 'chat_1';
const TOOLS = ['execute_code', 'issue_read_mcp_github', 'web_search'];
const HOUR = 3_600_000;
const permissions = { AGENT_EVENTS: { USE: true, CREATE: true } };

const connection: Connection = {
  id: 'conn_1',
  provider: 'github',
  installation: '4242',
  account: { id: '4242', name: 'acme' },
  status: 'active',
  createdBy: 'admin',
};

/**
 * The follow tool over the real grant service, with what they store kept in memory. The stores
 * themselves are covered over MongoDB in `subscribe.spec.ts` and `watch.spec.ts`.
 */
function setup() {
  const rows: Subscription[] = [];
  const held: Watch[] = [];
  const grants = new Map<string, RunGrant<SubscriptionIdentity>>();
  const decisions = new Map<string, { decision: 'approve' | 'reject'; access?: FollowAccess }>();
  const offered = [...TOOLS];
  /** What happens elsewhere between the last look at the offer and the trigger being made. */
  const beforeMade = jest.fn();
  const unused = async (): Promise<never> => {
    throw new Error('not used');
  };
  const storage: RunGrantStorage<SubscriptionIdentity> = {
    readRunGrant: async ({ subscriptionId }) => {
      const row = rows.find(({ id }) => id === subscriptionId);
      if (!row) return null;
      const { agentId, enabled, revision } = row;
      const enrollment = structuredClone(grants.get(row.id) ?? null);
      return { agentId, enabled, configRevision: revision, enrollment };
    },
    confirmRunGrant: async ({ identity, expectedRevision, enrollment }) => {
      const current = grants.get(identity.subscriptionId)?.revision ?? null;
      if (current !== expectedRevision) return false;
      grants.set(identity.subscriptionId, enrollment);
      return true;
    },
    revokeRunGrant: unused,
    admitRunGrant: unused,
    ...pinStorage<SubscriptionIdentity>(() => null),
  };
  const service: RunGrantService<SubscriptionIdentity> = createRunGrantService({
    storage,
    listed: true,
    getLimits: async () => ({ enabled: true, maxLifetimeHours: 168, requireAfterMs: 0 }),
    canUse: async () => true,
    resolveEnrollment: async () => [],
    resolveTools: async () => [{ agentId: AGENT, tools: [...offered] }],
  });
  const config = {
    endpoints: {
      agents: {
        events: {
          enabled: true,
          github: { appId: '${ID}', privateKey: '${KEY}', webhookSecret: '${SECRET}' },
        },
        capabilities: [AgentCapabilities.subscribe],
      },
    },
  } as unknown as AppConfig;
  const real = createProviders({ fetch: jest.fn() });
  const deps: SubscribeToolDeps = {
    env: { ID: '1', KEY: 'unused', SECRET: 'unused' },
    getAppConfig: async () => config,
    findRolesByNames: async () => [{ name: 'USER', permissions }],
    connections: { list: async () => [connection] },
    usable: async () => true,
    changed: async () => undefined,
    getConvo: async () => ({}),
    people: {
      see: async () => ({ ok: true, value: { kind: 'pr', reference: 'acme/widget#42' } }),
      linked: async () => 'linked',
    },
    providers: {
      list: real.list,
      refer: (...args) => {
        const named = real.refer(...args);
        return (
          named && {
            ...named,
            watch: {
              find: async () => ({ ok: true, value: { item: 'github:pr:7#42', label: args[0] } }),
            },
          }
        );
      },
    },
    subscriptions: {
      get: async (id) => rows.find((row) => row.id === id) ?? null,
      list: async () => [...rows],
      adopt: async (user, draft, _max, grant) => {
        beforeMade();
        const found = rows.find((row) => row.madeBy === 'agent');
        if (found) return found;
        const row = { ...draft, id: 'sub_1', user, madeBy: 'agent', revision: 0 };
        rows.push(row as Subscription);
        if (grant) grants.set(row.id, grant);
        return row as Subscription;
      },
    },
    watches: {
      list: async () => [...held],
      remove: async () => true,
      add: async (user, { needs, ...draft }: WatchDraft, { ttlMs }) => {
        const watch: Watch = {
          ...draft,
          ...(needs && { needs }),
          id: randomUUID(),
          user,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        };
        held.push(watch);
        return { ok: true, value: watch, created: true };
      },
    },
    grants: () => service,
    jobs: {
      getJobStore: () => ({
        getJob: async (streamId) =>
          ({
            streamId,
            userId: USER,
            resolvedToolApprovals: [...decisions].map(([toolCallId, { decision, access }]) => ({
              toolCallId,
              access,
              approval: { actionId: 'a', allowed_decisions: [], decision },
            })),
          }) as never,
      }),
    },
  };
  const call = createSubscribeCaller({
    app: {} as ServerRequest['app'],
    getDeps: () => deps,
    getAppConfig: async () => config,
    getRoleByName: async () => ({ permissions }) as never,
  });
  const identity: SubscriptionIdentity = {
    subscriptionId: 'sub_1',
    ownerId: USER,
    tenantId: null,
    agentId: AGENT,
    invocationMode: 'delegated',
  };
  const run = (args: object, toolCallId: string, tool = SUBSCRIBE) =>
    call({ id: USER, role: 'USER' } as never, {
      tool,
      toolCallId,
      limits: {},
      agentId: AGENT,
      isKept: true,
      isShared: false,
      inChannel: false,
      conversationId: CHAT,
      args: { item: 'acme/widget#42', ...args },
    });
  return {
    held,
    rows,
    beforeMade,
    offered,
    identity,
    service,
    run,
    preview: (args: object = {}) => run(args, 'none', 'preview_subscribe'),
    decide: (id: string, access?: FollowAccess, decision: 'approve' | 'reject' = 'approve') =>
      decisions.set(id, { decision, access }),
    /** A choice as the card makes it from the offer it shows. */
    choose: async (tools: string[], lifetimeHours = 168): Promise<FollowAccess> => {
      const view = rows.length
        ? await service.view(identity)
        : await service.draft({ ...identity, subscriptionId: 'draft' });
      return {
        offerDigest: view.offer!.digest,
        expectedRevision: view.revision,
        lifetimeHours,
        allow: {},
        tools,
      };
    },
    allowed: async () => (await service.view(identity)).tools.allowed,
  };
}

const needs = { tools: ['bash_tool', 'issue_read_mcp_github'], why: 'To fix findings' };

it('stores the chosen tools before the item is followed, whatever the call asks for', async () => {
  const { choose, decide, run, allowed, held } = setup();
  decide('call_1', await choose(['issue_read_mcp_github']));
  expect(await run({ needs }, 'call_1')).toHaveProperty('subscribed');
  expect(await allowed()).toEqual(['issue_read_mcp_github']);
  // The tool left out was turned down, so no notice offers it again.
  expect(held[0].needs).toEqual({ ...needs, tools: ['issue_read_mcp_github'] });
});

it.each<[string, (s: ReturnType<typeof setup>) => void]>([
  ['names tools without a card', () => undefined],
  ['is approved with no tool access chosen', ({ decide }) => decide('call_1')],
  ['is approved as another call', ({ decide }) => decide('call_2', 'keep')],
])('allows nothing when a follow %s', async (_what, prepare) => {
  const made = setup();
  prepare(made);
  expect(await made.run({ needs, bots: true }, 'call_1')).toHaveProperty('subscribed');
  expect(await made.allowed()).toEqual([]);
  expect(made.held[0]).not.toHaveProperty('tools');
  // Kept by the names a grant uses, for the notice under an event to offer.
  expect(made.held[0].needs?.tools).toEqual(['execute_code', 'issue_read_mcp_github']);
});

it('takes no tool access from the arguments of a call', async () => {
  const { choose, run, rows } = setup();
  const access = await choose(TOOLS);
  await expect(run({ access }, 'call_1')).rejects.toThrow();
  expect(rows).toEqual([]);
});

it('keeps tools from an item its person chose none for, also once another item has some', async () => {
  const { choose, decide, run, held, allowed } = setup();
  decide('call_1', 'none');
  expect(await run({ needs }, 'call_1')).toMatchObject({
    in_those_turns: expect.stringContaining('chose no tools'),
  });
  expect(held[0]).toMatchObject({ tools: false });
  // Turned down, so no later notice offers them again.
  expect(held[0]).not.toHaveProperty('needs');
  decide('call_2', await choose(['web_search']));
  await run({ item: 'acme/widget#43' }, 'call_2');
  expect(await allowed()).toEqual(['web_search']);
  expect(held.map(({ tools }) => tools)).toEqual([false, true]);
});

it('follows nothing when the tools changed after the person was asked', async () => {
  const { choose, decide, run, held, rows, offered } = setup();
  decide('call_1', await choose(['web_search']));
  offered.push('new_tool');
  expect(await run({}, 'call_1')).toMatchObject({ error: { code: 'access_changed' } });
  expect(held).toEqual([]);
  expect(rows).toEqual([]);
});

it('leaves no trigger without its access when a chosen tool goes away at that moment', async () => {
  const { choose, decide, run, rows, offered, allowed, beforeMade } = setup();
  decide('call_1', await choose(['web_search']));
  beforeMade.mockImplementation(() => offered.splice(offered.indexOf('web_search'), 1));
  expect(await run({}, 'call_1')).toHaveProperty('subscribed');
  expect(rows).toHaveLength(1);
  expect(await allowed()).toEqual(['web_search']);
});

it('takes the same choice of two cards answered at once, and no other', async () => {
  const { choose, decide, run, held, allowed } = setup();
  const same = await choose(['web_search']);
  decide('call_1', same);
  decide('call_2', same);
  decide('call_3', await choose(TOOLS));
  expect(await run({}, 'call_1')).toHaveProperty('subscribed');
  expect(await run({ item: 'acme/widget#43' }, 'call_2')).toHaveProperty('subscribed');
  expect(await run({ item: 'acme/widget#44' }, 'call_3')).toMatchObject({
    error: { code: 'access_changed' },
  });
  expect(held).toHaveLength(2);
  expect(await allowed()).toEqual(['web_search']);
});

it('lasts as long as each card said when two with the same tools are answered at once', async () => {
  const { choose, decide, run, held, allowed, service, identity } = setup();
  const end = async () => (await service.view(identity)).expiresAtMs ?? 0;
  for (const [index, hours] of [24, 168, 24].entries())
    decide(`call_${index}`, await choose(['web_search'], hours));
  await run({}, 'call_0');
  expect(await end()).toBeLessThanOrEqual(Date.now() + 24 * HOUR);
  expect(await run({ item: 'acme/widget#43' }, 'call_1')).toHaveProperty('subscribed');
  const longest = await end();
  expect(longest).toBeGreaterThan(Date.now() + 167 * HOUR);
  expect(await run({ item: 'acme/widget#44' }, 'call_2')).toHaveProperty('subscribed');
  expect(await end()).toBe(longest);
  expect(held).toHaveLength(3);
  expect(await allowed()).toEqual(['web_search']);
});

it('keeps the skills a person chose of those the agent asked for', async () => {
  const { choose, decide, run, held, offered } = setup();
  const [refunds, orders] = ['a', 'b'].map((id) => skillItem(id.repeat(24)));
  offered.push(refunds, orders);
  decide('call_1', await choose([refunds]));
  await run({ needs: { tools: ['skill'] } }, 'call_1');
  expect(held[0].needs?.tools).toEqual([refunds]);
});

it('adds to what is there already, and leaves it alone when kept', async () => {
  const { choose, decide, run, allowed, service, identity } = setup();
  decide('call_1', await choose(['web_search'], 48));
  await run({}, 'call_1');
  const { revision, expiresAtMs } = await service.view(identity);
  expect(expiresAtMs).toBeLessThanOrEqual(Date.now() + 48 * HOUR);
  decide('call_2', { keep: revision! });
  await run({ item: 'acme/widget#43' }, 'call_2');
  expect((await service.view(identity)).revision).toBe(revision);
  decide('call_3', await choose(['web_search', 'execute_code']));
  await run({ item: 'acme/widget#44' }, 'call_3');
  expect([...(await allowed())].sort()).toEqual(['execute_code', 'web_search']);
});

it('lets bots in for the item a person approved, and says on the card what that changes', async () => {
  const { decide, preview, run, held, rows } = setup();
  expect(await preview({ bots: true })).toMatchObject({
    terms: { bots: true, agentId: AGENT },
  });
  decide('call_1', 'none');
  await run({ bots: true }, 'call_1');
  expect(held[0].bots).toBe(true);
  expect(rows[0].bots).toBe(false);
  expect(await preview({ bots: true })).toMatchObject({
    terms: { bots: true, botsAdded: true, subscription: 'sub_1' },
  });
  expect(await preview()).toMatchObject({ terms: { bots: false } });
  // Nobody was asked about this one.
  const answer = await run({ item: 'acme/widget#43', bots: true }, 'call_2');
  expect(held[1]).not.toHaveProperty('bots');
  expect(answer).toMatchObject({ not_delivered: expect.stringContaining('by bots') });
});
