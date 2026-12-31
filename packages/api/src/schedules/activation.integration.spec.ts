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

async function setup() {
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
  return {
    create,
    edit,
    service,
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

it('uses saved consent on enable and when changing strictness', async () => {
  const f = await setup();
  const result = await f.create(true, false);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const id = result.value.schedule.id;
  expect(f.probes).toEqual([]);
  expect(await f.edit(id, { enabled: true })).toMatchObject({ enabled: true });
  for (const mcpStrict of [false, true]) {
    const view = await f.service.view(f.probes[0].identity);
    const authorization = {
      expectedRevision: view.revision,
      offerDigest: view.offer!.digest,
      lifetimeHours: 1,
      allow: { files: ['read'] },
    };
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
