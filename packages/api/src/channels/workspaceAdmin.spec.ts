import '~/mcp/registry/__tests__/helpers/setupCredsEnv';
import { Keyv } from 'keyv';
import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { FileSources, channelConfigSchema } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  createSlackWorkspaceStorage,
  createSlackRouteStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import type { ChannelIdentityRecord } from '@librechat/data-schemas';
import {
  createSlackChannelNamer,
  createSlackEventMarker,
  createSlackGatewayPulse,
  createSlackWorkspaceAdminHandlers,
} from './workspaceAdmin';
import { createSlackWorkspaceSettingsReader } from './workspaceRuntime';
import { encryptCredential } from '~/crypto/credentials';

describe('Slack workspace administration', () => {
  const db = new mongoose.Mongoose();
  let mongo: MongoMemoryReplSet;
  let storage: ReturnType<typeof createSlackWorkspaceStorage>;
  let channels: ReturnType<typeof createMethods>;
  let request: ReturnType<typeof supertest>;
  let name: ReturnType<typeof createSlackChannelNamer>;
  let manageAllowed = true;
  let links: ChannelIdentityRecord[] = [];
  const slack = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const visible = new Map([['agent-sales', 'Sales Agent']]);
  const config = channelConfigSchema.parse({
    enabled: true,
    transport: 'webhook',
    slackApp: { enabled: true },
  });
  const scoped = <T>(task: () => Promise<T>) => tenantStorage.run({ tenantId: 'org-a' }, task);
  const reply = (body: object) => new Response(JSON.stringify(body));
  const sent = (method: string) =>
    slack.mock.calls.filter(([url]) => String(url).endsWith(`/api/${method}`));

  async function install(): Promise<string> {
    await storage.configureApp(
      {
        appId: 'A123',
        clientId: '123.456',
        encryptedClientSecret: await encryptCredential('oauth-secret'),
        encryptedSigningSecret: await encryptCredential('signing-secret'),
      },
      'admin',
    );
    await storage.startInstall({
      stateHash: 'install-1',
      appId: 'A123',
      clientId: '123.456',
      userId: 'admin',
      expiresAt: new Date(Date.now() + 60000),
    });
    const claim = await storage.claimInstall('install-1', 'admin', new Date());
    if (!claim) throw new Error('Missing test claim');
    const result = await storage.completeInstall(
      'install-1',
      claim.callbackId,
      {
        appId: 'A123',
        teamId: 'T123',
        teamName: 'Acme',
        botUserId: 'UBOT',
        scopes: [],
        encryptedBotToken: await encryptCredential('xoxb-acme'),
      },
      new Date(),
    );
    if (!result.ok) throw new Error(result.code);
    return result.workspace.workspaceId;
  }
  async function connect(workspaceId: string, agentId: string, channelId: string) {
    await channels.createAgentChannel({
      workspaceId,
      channelId,
      agentId,
      createdBy: 'owner',
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'consent',
    });
  }

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(db);
    channels = createMethods(db);
    storage = createSlackWorkspaceStorage(db);
    const readSettings = createSlackWorkspaceSettingsReader({
      storage,
      publicBaseUrl: 'https://api.example',
      clientBaseUrl: 'https://chat.example',
      readAppConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: { agents: { channels: config } },
      }),
    });
    name = createSlackChannelNamer({ storage, readSettings, fetch: slack });
    const handlers = createSlackWorkspaceAdminHandlers({
      storage,
      routes: createSlackRouteStorage(db),
      channels,
      listLinks: async () => links,
      getAgentName: async (id) => visible.get(id),
      findAgentIdentity: createMethods(db).findAgentIdentity,
      canManage: async () => manageAllowed,
      isPrincipalActive: async () => true,
      readSettings,
      fetch: slack,
      logError: jest.fn(),
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'admin', tenantId: 'org-a' } });
      tenantStorage.run({ tenantId: 'org-a' }, () => next());
    });
    app.get('/:workspaceId/channels', handlers.channels);
    app.post('/:workspaceId/test', handlers.test);
    app.get('/:workspaceId/routes', handlers.routes);
    app.put('/:workspaceId/routes', handlers.assignRoute);
    app.delete('/:workspaceId/routes', handlers.removeRoute);
    request = supertest(app);
  }, 60000);
  beforeEach(async () => {
    manageAllowed = true;
    links = [];
    slack.mockReset().mockImplementation(async (url, init) => {
      const params = new URLSearchParams(String(init?.body));
      if (String(url).endsWith('/conversations.list'))
        return params.get('cursor')
          ? reply({ ok: true, channels: [{ id: 'G2', name: 'sales-leads', is_private: true }] })
          : reply({
              ok: true,
              channels: [
                { id: 'C1', name: 'general' },
                { id: 'C3', name: 'sales' },
              ],
              response_metadata: { next_cursor: 'page-2' },
            });
      if (String(url).endsWith('/conversations.info'))
        return reply({ ok: true, channel: { id: params.get('channel'), name: 'far-away' } });
      return reply({ ok: true });
    });
    await runAsSystem(async () => {
      for (const name of [
        'AgentChannel',
        'SlackWorkspace',
        'SlackInstall',
        'SlackInstallGeneration',
        'SlackRoute',
        'Agent',
        'ChannelScope',
      ])
        await db.models[name]?.deleteMany({});
    });
  });
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('routes a picked channel to a connected agent, lists it by name, and removes it', async () => {
    const workspaceId = await scoped(install);
    await scoped(() => connect(workspaceId, 'agent-sales', 'binding-sales'));
    await scoped(() => connect(workspaceId, 'agent-private', 'binding-private'));

    const picker = await request.get(`/${workspaceId}/channels?q=%23sales`).expect(200);
    expect(picker.body.channels.map((channel: { name: string }) => channel.name)).toEqual([
      'sales',
      'sales-leads',
    ]);

    // A pasted link reaches a channel past the pages the list reads.
    const linked = await request
      .get(`/${workspaceId}/channels`)
      .query({ q: 'https://acme.slack.com/archives/C9OTHER1' })
      .expect(200);
    expect(linked.body.channels).toEqual([
      { id: 'C9OTHER1', name: 'far-away', private: false, routed: false },
    ]);

    const assigned = await request
      .put(`/${workspaceId}/routes`)
      .send({ externalChannelId: 'C3', channelId: 'binding-sales' })
      .expect(200);
    const table = await request.get(`/${workspaceId}/routes`).expect(200);
    expect(table.body.agents).toEqual([
      { agentId: 'agent-sales', channelId: 'binding-sales', name: 'Sales Agent' },
    ]);
    expect(table.body.routes).toEqual([
      expect.objectContaining({
        externalChannelId: 'C3',
        channelName: 'sales',
        agentName: 'Sales Agent',
        revision: assigned.body.revision,
      }),
    ]);
    const routed = await request.get(`/${workspaceId}/channels?q=sales`).expect(200);
    expect(routed.body.channels[0]).toMatchObject({ id: 'C3', routed: true });

    await request
      .put(`/${workspaceId}/routes`)
      .send({ externalChannelId: 'C1', channelId: 'binding-private' })
      .expect(409, { error: 'channel_unavailable' });

    await request
      .delete(`/${workspaceId}/routes`)
      .send({ externalChannelId: 'C3', expectedRevision: assigned.body.revision })
      .expect(204);
    expect((await request.get(`/${workspaceId}/routes`).expect(200)).body.routes).toEqual([]);

    // A DM route set from the agent's own settings can be reassigned and removed here too.
    const dm = await request
      .put(`/${workspaceId}/routes`)
      .send({ externalChannelId: 'D9ABCDEF', channelId: 'binding-sales' })
      .expect(200);
    await request
      .delete(`/${workspaceId}/routes`)
      .send({ externalChannelId: 'D9ABCDEF', expectedRevision: dm.body.revision })
      .expect(204);
  });

  it('tells a deleted agent behind a route from one the caller may not view', async () => {
    const workspaceId = await scoped(install);
    await scoped(() => connect(workspaceId, 'agent-private', 'binding-private'));
    await scoped(() => connect(workspaceId, 'agent-gone', 'binding-gone'));
    await scoped(() =>
      db.models.Agent.create({
        id: 'agent-private',
        provider: 'openai',
        model: 'mock-model',
        author: '000000000000000000000001',
      }),
    );
    const routes = createSlackRouteStorage(db);
    for (const [externalChannelId, channelId] of [
      [undefined, 'binding-private'],
      ['C3', 'binding-gone'],
    ]) {
      const assigned = await scoped(() =>
        routes.assign({
          userId: 'admin',
          workspaceId,
          externalChannelId,
          channelId: channelId!,
          channelRevision: 'consent',
          isBotAdmin: true,
        }),
      );
      expect(assigned.ok).toBe(true);
    }

    const table = await request.get(`/${workspaceId}/routes`).expect(200);
    const rows = new Map(
      table.body.routes.map((row: { agentId: string }) => [row.agentId, row] as const),
    );
    expect(rows.get('agent-gone')).toMatchObject({ agentDeleted: true });
    expect(rows.get('agent-private')).not.toHaveProperty('agentDeleted');
  });

  it('asks for a reconnect when Slack refuses the channel scope', async () => {
    const workspaceId = await scoped(install);
    slack.mockImplementation(async () => reply({ ok: false, error: 'missing_scope' }));
    await request.get(`/${workspaceId}/channels`).expect(409, { error: 'missing_scopes' });
    // The table still loads, with channel IDs in place of names.
    const table = await request.get(`/${workspaceId}/routes`).expect(200);
    expect(table.body).toEqual({ routes: [], agents: [] });
  });

  it('sends the test DM only to the linked Slack account of the requesting user', async () => {
    const workspaceId = await scoped(install);
    await request.post(`/${workspaceId}/test`).expect(409, { error: 'not_linked' });
    const link = (appId: string, externalUserId: string) =>
      ({
        state: 'active',
        expiresAtMs: Date.now() + 60000,
        identity: { teamId: 'T123', appId, externalUserId },
      }) as ChannelIdentityRecord;
    // A newer link through another app in the same team names a different Slack account.
    links = [link('A999', 'UOTHER')];
    await request.post(`/${workspaceId}/test`).expect(409, { error: 'not_linked' });
    links = [link('A999', 'UOTHER'), link('A123', 'UADMIN')];
    await request.post(`/${workspaceId}/test`).expect(204);
    const [[, init]] = sent('chat.postMessage');
    expect(new URLSearchParams(String(init?.body)).get('channel')).toBe('UADMIN');
  });

  it('keeps the workspace tools from users who do not manage the bot', async () => {
    const workspaceId = await scoped(install);
    manageAllowed = false;
    await request.get(`/${workspaceId}/routes`).expect(403, { error: 'bot_access_required' });
    expect(slack).not.toHaveBeenCalled();
  });

  it('records a team event once per interval and shows it in the workspace metadata', async () => {
    const workspaceId = await scoped(install);
    let now = Date.parse('2026-12-01T10:00:00Z');
    const mark = createSlackEventMarker(storage, jest.fn(), () => now);
    await scoped(async () => mark(workspaceId));
    await new Promise((resolve) => setTimeout(resolve, 50));
    now += 60_000;
    await scoped(async () => mark(workspaceId));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const workspace = await scoped(() => storage.metadata(workspaceId, 'admin'));
    expect(workspace?.lastEventAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('names a private channel for the Slack mark but not a group DM', async () => {
    const workspaceId = await scoped(install);
    slack.mockImplementation(async (_url, init) => {
      const channel = new URLSearchParams(String(init?.body)).get('channel');
      return channel === 'G9'
        ? reply({ ok: true, channel: { id: 'G9', name: 'mpdm-ana--bo-1', is_mpim: true } })
        : reply({ ok: true, channel: { id: channel, name: 'sales-leads', is_private: true } });
    });
    await expect(scoped(() => name(workspaceId, 'G2'))).resolves.toBe('sales-leads');
    await expect(scoped(() => name(workspaceId, 'G9'))).resolves.toBeUndefined();
  });
});

it('keeps both kinds of gateway when two servers record them at the same time', async () => {
  const cache = new Keyv();
  const first = createSlackGatewayPulse(cache, jest.fn());
  const second = createSlackGatewayPulse(cache, jest.fn());
  first.beat();
  second.beat({ tenantAddresses: true });
  await new Promise(setImmediate);
  await expect(first.read()).resolves.toEqual({ seen: true, addressed: true, outdated: true });
});

it('shares its check-ins with a server that has not been updated yet', async () => {
  const cache = new Keyv();
  const pulse = createSlackGatewayPulse(cache, jest.fn());
  /* The two entries a server of the release before writes and reads. */
  await cache.set('gateway', Date.now());
  await cache.set('gateway:tenant-addresses', Date.now());
  await expect(pulse.read()).resolves.toEqual({ seen: true, addressed: true, outdated: false });
  await cache.clear();
  /* All such a server records of an old gateway. */
  await cache.set('gateway', Date.now());
  await expect(pulse.read()).resolves.toEqual({ seen: true, addressed: false, outdated: true });
  await cache.clear();
  pulse.beat({ tenantAddresses: true });
  await new Promise(setImmediate);
  await expect(cache.get('gateway')).resolves.toEqual(expect.any(Number));
  await expect(cache.get('gateway:tenant-addresses')).resolves.toEqual(expect.any(Number));
});

it('reads what the gateways that check in can do, judged by one clock', async () => {
  const values = new Map<string, number>();
  let now = 1_000_000;
  const cache = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: number) => {
      values.set(key, value);
      return true;
    },
  } as Parameters<typeof createSlackGatewayPulse>[0];
  const pulse = createSlackGatewayPulse(cache, jest.fn(), () => now);
  const written = () => new Promise(setImmediate);
  const read = async (after: number) => {
    await written();
    now += after;
    return pulse.read();
  };
  pulse.beat();
  expect(await read(0)).toEqual({ seen: true, addressed: false, outdated: true });
  /* An updated gateway beside the old one: the old one still needs its update. */
  now += 15_000;
  pulse.beat({ tenantAddresses: true });
  expect(await read(0)).toEqual({ seen: true, addressed: true, outdated: true });
  /* The old one is gone and the updated one stops later: never old again, only offline. */
  now += 120_000;
  pulse.beat({ tenantAddresses: true });
  expect(await read(0)).toEqual({ seen: true, addressed: true, outdated: false });
  expect(await read(119_999)).toEqual({ seen: true, addressed: true, outdated: false });
  expect(await read(1)).toEqual({ seen: false, addressed: false, outdated: false });
  /* An updated gateway stops just after an old one: offline, and never read as old on the way. */
  pulse.beat();
  now += 10_000;
  pulse.beat({ tenantAddresses: true });
  now += 21_000;
  pulse.beat({ tenantAddresses: true });
  expect(await read(99_000)).toEqual({ seen: false, addressed: false, outdated: false });
});
