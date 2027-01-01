import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AgentCapabilities,
  FileSources,
  Permissions,
  PermissionTypes,
} from 'librechat-data-provider';
import {
  createMethods,
  createModels,
  createScheduleMCPConsentStorage,
} from '@librechat/data-schemas';
import type { AppConfig, AgentGraphAccessContext, IRole, IUser } from '@librechat/data-schemas';
import type { ScheduledMCPIdentity } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types';
import { createScheduledMCPBearerHost, resolveScheduledMCPBearerConfig } from './bearer';
import { createRunGrantTargetResolver } from '~/agents/authority/offer';
import { createRunGrantExecution } from '~/agents/authority/execution';
import { createScheduleMCPConsentHost } from './authorization/host';
import { createSchedulesHandlers } from './handlers';
import { createScheduleMCPPreflight } from './mcp';
import { DEFAULT_SCHEDULE_LIMITS } from './types';
import { createScheduleWriter } from './write';

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  await models.Schedule.init();
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function setup(onMail?: () => Promise<void>) {
  const user = { id: new mongoose.Types.ObjectId().toString(), role: 'USER' } as IUser;
  const methods = createMethods(mongoose);
  const storage = createScheduleMCPConsentStorage(mongoose);
  const limits = {
    ...DEFAULT_SCHEDULE_LIMITS,
    mcpConsent: { enabled: true, maxLifetimeHours: 1 },
  };
  const server = (name: string) =>
    ({
      type: 'streamable-http',
      source: 'yaml',
      url: `https://${name}.test/mcp`,
      headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
    }) satisfies ParsedServerConfig;
  const servers = { files: server('files'), mail: server('mail') };
  const resources = Object.fromEntries(
    Object.entries(servers).map(([name, config]) => [
      name,
      {
        url: config.url,
        credentialMode: 'resource_bearer' as const,
        issuer: 'https://issuer.test/',
        audience: name,
        scopes: ['read'],
      },
    ]),
  );
  const getAppConfig = async () =>
    ({
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      interfaceConfig: {
        schedules: { use: true, create: true, mcpConsent: { ...limits.mcpConsent, resources } },
      },
      endpoints: { agents: { capabilities: [AgentCapabilities.tools] } },
      mcpConfig: servers,
    }) as AppConfig;
  const findUser = async () => user;
  const getRoleByName = async () =>
    ({
      permissions: {
        [PermissionTypes.SCHEDULES]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
        [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
      },
    }) as IRole;
  const getNodes = async (ids: string[]) =>
    ids.map((id) => ({
      id,
      provider: 'test',
      model: 'test',
      tools: ['read_mcp_files', 'read_mcp_mail'],
    }));
  const resolveGraphAccess = async () => ({}) as AgentGraphAccessContext;
  const getModelsConfig = async () => ({ test: ['test'] });
  const ensureConfigServers = async () => servers;
  const getServers = async () => servers;
  const getLimits = async () => limits;
  const canViewAgent = async () => true;
  const resolveEnrollment = createRunGrantTargetResolver({
    findUser,
    getAppConfig,
    getNodes,
    resolveGraphAccess,
    getModelsConfig,
    ensureConfigServers,
    getServers,
    canUseRoot: canViewAgent,
  });
  const { service } = createScheduleMCPConsentHost({
    storage,
    methods,
    getLimits,
    findUser,
    getRoleByName,
    canViewAgent,
    resolveEnrollment,
  });
  const probes: {
    identity: ScheduledMCPIdentity;
    stage: string;
    server: string;
    saved: boolean;
  }[] = [];
  const scheduledBearerHost = createScheduledMCPBearerHost({
    authority: service.authority,
    resolveEnrollment,
    async resolveBearer({ identity, stage, resource }) {
      probes.push({
        identity,
        stage,
        server: resource.serverName,
        saved: (await storage.readRunGrant(identity)) != null,
      });
      if (resource.serverName === 'mail' && stage === 'activation') await onMail?.();
      return {
        state: 'ready',
        accessToken: 'test-only',
        expiresAtMs: Date.now() + 60_000,
        issuer: resource.issuer!,
        audience: resource.audience!,
        resourceUrl: resource.url,
      };
    },
  });
  const connected: string[] = [];
  const preflightMCP = createScheduleMCPPreflight({
    execution: createRunGrantExecution({
      storage,
      loadAuthorization: async () => ({ authority: service.authority }),
    }),
    scheduledBearerHost,
    getUser: findUser,
    getAppConfig,
    getRoleByName,
    getAgentGraphNodes: getNodes,
    resolveAgentGraphAccess: resolveGraphAccess,
    getModelsConfig,
    ensureConfigServers,
    getServerConfigs: getServers,
    findPluginAuthsByKeys: async () => [],
    async connect({ serverName, serverConfig, requestScopedConnections }) {
      await resolveScheduledMCPBearerConfig({
        user,
        config: serverConfig!,
        serverName,
        context: requestScopedConnections,
      });
      connected.push(serverName);
      return {
        fetchToolsSnapshot: async () => ({
          tools: [{ name: 'read', inputSchema: { type: 'object' as const } }],
          complete: true,
        }),
      };
    },
  });
  const deps = {
    methods,
    preflightMCP,
    getLimits,
    canViewAgent,
    grant: service.grant,
    renew: service.renew,
    canUseProject: async () => true,
    filterOwnedFileIds: async (ids: string[]) => ids,
    markFilesUsed: async () => undefined,
    isUserDeleting: async () => false,
  };
  const writer = createScheduleWriter(deps);
  const handlers = createSchedulesHandlers({
    ...deps,
    fireNow: async () => null,
    deleteSchedule: async () => 'deleted',
  });
  const draft = await service.draft({
    scheduleId: 'draft',
    ownerId: user.id,
    tenantId: null,
    agentId: 'root',
    invocationMode: 'delegated',
  });
  const create = (mcpStrict: boolean, enabled = true) =>
    writer.create(
      { user },
      {
        name: 'Digest',
        prompt: 'Summarize',
        agent_id: 'root',
        target: 'new',
        timezone: 'UTC',
        cadence: { frequency: 'daily', hour: 8, minute: 0 },
        enabled,
        mcpStrict,
        clientRequestId: randomUUID(),
        authorization: {
          offerDigest: draft.offer!.digest,
          allow: { files: ['read'] },
          lifetimeHours: 1,
        },
      },
      new AbortController().signal,
    );
  async function edit(id: string, body: Record<string, unknown>) {
    const req = { user, body, params: { id } } as ServerRequest;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as Partial<Response>;
    await handlers.updateSchedule(req, res as Response);
    return methods.getScheduleById(id, user.id);
  }
  async function choice(identity: ScheduledMCPIdentity, ...servers: string[]) {
    const view = await service.view(identity);
    return {
      expectedRevision: view.revision,
      offerDigest: view.offer!.digest,
      lifetimeHours: 1,
      allow: Object.fromEntries(servers.map((server) => [server, ['read']])),
    };
  }
  return {
    create,
    edit,
    choice,
    methods,
    service,
    connected,
    probes,
    limits,
    storage,
    check: (scheduleId: string) =>
      preflightMCP('root', user, { scheduleId, stage: 'invoke', concurrency: 2 }),
  };
}

it.each([true, false])(
  'probes only the allowed server before inserting (strict %s)',
  async (strict) => {
    const f = await setup();
    const result = await f.create(strict);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    const id = result.value.schedule.id;
    expect(f.probes).toEqual([
      expect.objectContaining({
        stage: 'activation',
        server: 'files',
        saved: false,
        identity: expect.objectContaining({ scheduleId: id }),
      }),
    ]);
    const { identity } = f.probes[0];
    const saved = await f.storage.readRunGrant(identity);
    expect(saved?.enrollment?.consents.map((entry) => entry.resource.serverName)).toEqual([
      'files',
    ]);
    await f.service.revoke(identity, saved!.enrollment!.revision);
    await expect(f.check(id)).rejects.toMatchObject({
      outcomes: expect.arrayContaining([
        expect.objectContaining({ server: 'files', reason: 'consent_revoked' }),
      ]),
    });
  },
);

it('checks a strict edit against the servers it will grant', async () => {
  const f = await setup();
  await f.create(true);
  const { identity } = f.probes[0];
  const authorization = await f.choice(identity, 'files', 'mail');
  const saved = await f.edit(identity.scheduleId, { name: 'Both', authorization });
  expect(saved).toMatchObject({
    name: 'Both',
    configRevision: 1,
    mcpConsent: { scheduleRevision: 1 },
  });
  expect(saved?.mcpConsent?.consents.map((c) => c.resource.serverName).sort()).toEqual([
    'files',
    'mail',
  ]);
});

it('renews an expired grant on a strict edit', async () => {
  const f = await setup();
  await f.create(true);
  const { identity } = f.probes[0];
  const id = identity.scheduleId;
  await mongoose.models.Schedule.updateOne(
    { id },
    {
      $set: {
        'mcpConsent.grantedAtMs': 1,
        'mcpConsent.absoluteExpiresAtMs': 2,
        'mcpConsent.consents.$[].grantedAtMs': 1,
        'mcpConsent.consents.$[].absoluteExpiresAtMs': 2,
      },
    },
  );
  await expect(f.check(id)).rejects.toMatchObject({
    outcomes: [expect.objectContaining({ reason: 'consent_expired' })],
  });
  const authorization = await f.choice(identity, 'files');
  expect(await f.edit(id, { name: 'Renewed', authorization })).toMatchObject({ configRevision: 1 });
  await expect(f.check(id)).resolves.toEqual([{ server: 'files', status: 'ready' }]);
});

it('keeps the saved grant through a refused probe, a failed write and a retry', async () => {
  let offline = true;
  const f = await setup(async () => {
    if (offline) throw new Error('mail unavailable');
  });
  await f.create(true);
  const { identity } = f.probes[0];
  const id = identity.scheduleId;
  const before = await f.methods.getScheduleById(id);
  const edit = async () =>
    f.edit(id, {
      name: 'Mail',
      authorization: await f.choice(identity, 'mail'),
    });
  expect(await edit()).toEqual(before);
  offline = false;
  jest.spyOn(f.methods, 'updateScheduleById').mockRejectedValueOnce(new Error('write failed'));
  await expect(edit()).rejects.toThrow('write failed');
  expect(await f.methods.getScheduleById(id)).toEqual(before);
  await expect(f.check(id)).resolves.toEqual([{ server: 'files', status: 'ready' }]);
  expect(await edit()).toMatchObject({ name: 'Mail', configRevision: 1 });
  await expect(f.check(id)).resolves.toEqual([{ server: 'mail', status: 'ready' }]);
});

it('keeps an overlapping run and a winning edit independent of the losing grant', async () => {
  const f = await setup(async () => {
    await f.check(id);
    await f.edit(id, { name: 'Winner', authorization: await f.choice(identity, 'files') });
  });
  await f.create(true);
  const { identity } = f.probes[0];
  const id = identity.scheduleId;
  const saved = await f.edit(id, {
    name: 'Loser',
    authorization: await f.choice(identity, 'mail'),
  });
  expect(saved).toMatchObject({ name: 'Winner', configRevision: 1 });
  expect(f.connected).not.toContain('mail');
  expect(f.probes.filter((p) => p.stage === 'mint').map((p) => p.server)).toEqual(['files']);
  await expect(f.check(id)).resolves.toEqual([{ server: 'files', status: 'ready' }]);
});

it('refuses a strict replacement revoked during the bearer lookup', async () => {
  const f = await setup(async () => {
    await f.service.revoke(identity, authorization.expectedRevision!);
  });
  await f.create(true);
  const { identity } = f.probes[0];
  const authorization = await f.choice(identity, 'mail');
  const saved = await f.edit(identity.scheduleId, { name: 'Mail', authorization });
  expect(f.connected).not.toContain('mail');
  expect(saved).toMatchObject({
    configRevision: 0,
    mcpConsent: { revokedAtMs: expect.any(Number) },
  });
});

it('keeps permissive edits on the stored bearer path', async () => {
  const f = await setup();
  await f.create(false);
  const { identity } = f.probes[0];
  const authorization = await f.choice(identity, 'mail');
  const saved = await f.edit(identity.scheduleId, { name: 'Mail', authorization });
  expect(saved).toMatchObject({ configRevision: 1 });
  expect(f.probes.map((p) => p.server)).not.toContain('mail');
  await expect(f.check(identity.scheduleId)).resolves.toEqual([
    { server: 'mail', status: 'ready' },
  ]);
});

it('requires a stored grant on enable and a strict edit without a new choice', async () => {
  const f = await setup();
  await f.create(true);
  const { identity } = f.probes[0];
  const id = identity.scheduleId;
  const { revision } = await f.service.view(identity);
  await f.service.revoke(identity, revision!);
  expect(await f.edit(id, { name: 'Refused' })).toMatchObject({ name: 'Digest' });
  await f.edit(id, { enabled: false });
  expect(await f.edit(id, { enabled: true })).toMatchObject({ enabled: false });
});

it('checks a new agent against its own offer on a strict edit', async () => {
  const f = await setup();
  await f.create(true);
  const { identity } = f.probes[0];
  const agentId = 'other';
  const draft = await f.service.draft({ ...identity, agentId, scheduleId: 'draft' });
  const saved = await f.edit(identity.scheduleId, {
    agent_id: agentId,
    authorization: {
      offerDigest: draft.offer!.digest,
      allow: { mail: ['read'] },
      lifetimeHours: 1,
    },
  });
  expect(saved).toMatchObject({
    agent_id: agentId,
    mcpConsent: { consents: [{ identity: { agentId }, resource: { serverName: 'mail' } }] },
  });
});

it('uses saved consent on enable and when changing strictness', async () => {
  const f = await setup();
  const result = await f.create(true, false);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const id = result.value.schedule.id;
  expect(f.probes).toEqual([]);
  expect(await f.edit(id, { enabled: true })).toMatchObject({ enabled: true });
  for (const mcpStrict of [false, true]) {
    const authorization = await f.choice(f.probes[0].identity, 'files');
    expect(await f.edit(id, { mcpStrict, authorization })).toMatchObject({ mcpStrict });
  }
  expect(f.probes).toContainEqual(expect.objectContaining({ saved: true, stage: 'activation' }));
});

it('cannot use the pending grant after the writer refuses the insert', async () => {
  const f = await setup();
  f.limits.maxPerUser = 0;
  await expect(f.create(true)).resolves.toMatchObject({
    ok: false,
    error: { code: 'limit_reached' },
  });
  const { identity } = f.probes[0];
  expect(await f.storage.readRunGrant(identity)).toBeNull();
  await expect(f.check(identity.scheduleId)).rejects.toMatchObject({
    outcomes: expect.arrayContaining([
      expect.objectContaining({ server: 'files', reason: 'consent_missing' }),
    ]),
  });
});
