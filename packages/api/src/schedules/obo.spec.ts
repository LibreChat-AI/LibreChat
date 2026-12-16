/** Symmetric test cipher; production encryption is covered by data-schemas crypto tests. */
jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    encryptV2: jest.fn(async (value: string) => `test:${Buffer.from(value).toString('base64')}`),
    decryptV2: jest.fn(async (value: string) =>
      Buffer.from(value.slice('test:'.length), 'base64').toString('utf8'),
    ),
  };
});

import { Permissions, PermissionTypes } from 'librechat-data-provider';
import { decryptV2 } from '@librechat/data-schemas';
import type { AppConfig, IUser, IToken } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '../mcp/types';
import type { ScheduleGrantRow, ScheduledOboServiceDeps } from './obo';
import { createScheduledOboService, SCHEDULED_OBO_TOKEN_TYPE } from './obo';

interface FakeTokenCreateData {
  userId: string;
  type?: string;
  identifier?: string;
  token: string;
  expiresIn: number;
  [key: string]: unknown;
}

interface FakeTokenUpdateData {
  expiresAt?: Date;
  [key: string]: unknown;
}

const USER_ID = 'owner-1';
const SCHEDULE_ID = 'schedule-1';
const SERVER = 'Graph';
const URL = 'https://mcp.example.test/graph';
const SCOPES = 'api://graph/.default';

const user = {
  id: USER_ID,
  _id: USER_ID,
  role: 'USER',
  tenantId: undefined,
  openidId: 'subject-1',
  openidIssuer: 'https://idp.example.test',
  email: 'owner@example.test',
} as unknown as IUser;

const role = {
  permissions: {
    [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
    [PermissionTypes.SCHEDULES]: { [Permissions.USE]: true },
    [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
  },
};

const serverConfig = {
  type: 'streamable-http',
  url: URL,
  source: 'config',
  obo: { scopes: SCOPES },
} as unknown as ParsedServerConfig;

const schedule: ScheduleGrantRow = {
  id: SCHEDULE_ID,
  user: USER_ID,
  agent_id: 'agent-1',
  enabled: true,
  configRevision: 1,
};

const tenantContext = {
  scheduleId: SCHEDULE_ID,
  ownerId: USER_ID,
  tenantId: undefined,
  agentId: 'agent-1',
  invocationMode: 'delegated' as const,
};

function makeAppConfig(overrides: Partial<AppConfig['interfaceConfig']> = {}): AppConfig {
  return {
    mcpConfig: {
      [SERVER]: serverConfig,
    },
    interfaceConfig: {
      schedules: { use: true, oboServers: [SERVER] },
      ...overrides,
    },
  } as unknown as AppConfig;
}

function makeTokenStore() {
  const rows = new Map<string, IToken & { metadata?: Map<string, unknown> }>();
  const keyOf = (userId: string, type: string, identifier?: string) =>
    `${userId}\u0000${type}\u0000${identifier ?? ''}`;
  const matches = (row: IToken, query: Record<string, unknown>) => {
    if (query.userId !== undefined && String(row.userId) !== String(query.userId)) return false;
    if (query.type !== undefined && row.type !== query.type) return false;
    if (query.token !== undefined && row.token !== query.token) return false;
    if (query.identifier !== undefined) {
      if (query.identifier instanceof RegExp) {
        if (!query.identifier.test(row.identifier ?? '')) return false;
      } else if (row.identifier !== query.identifier) {
        return false;
      }
    }
    return true;
  };
  const findToken = jest.fn(async (query: Record<string, unknown>) => {
    for (const row of rows.values()) if (matches(row, query)) return row;
    return null;
  });
  const listTokens = jest.fn(async (query: Record<string, unknown>) =>
    [...rows.values()].filter((row) => matches(row, query)),
  );
  const createToken = jest.fn(async (data: FakeTokenCreateData) => {
    const now = new Date();
    const row = {
      ...data,
      createdAt: now,
      expiresAt: new Date(now.getTime() + data.expiresIn * 1000),
    } as unknown as IToken;
    rows.set(keyOf(data.userId, data.type ?? '', data.identifier), row);
    return row;
  });
  const updateToken = jest.fn(
    async (query: Record<string, unknown>, update: FakeTokenUpdateData) => {
      for (const [key, row] of rows.entries()) {
        if (!matches(row, query)) continue;
        const next = { ...row, ...update } as IToken;
        if (update.expiresAt) next.expiresAt = update.expiresAt;
        rows.set(key, next);
        return next;
      }
      return null;
    },
  );
  const deleteTokens = jest.fn(async (query: Record<string, unknown>) => {
    let deletedCount = 0;
    for (const [key, row] of rows.entries()) {
      if (matches(row, query)) {
        rows.delete(key);
        deletedCount += 1;
      }
    }
    return { deletedCount };
  });
  return { rows, findToken, listTokens, createToken, updateToken, deleteTokens };
}

function setup(overrides: Partial<ScheduledOboServiceDeps> = {}) {
  const store = makeTokenStore();
  const held = new Set<string>();
  const flowManager = {
    acquireLease: jest.fn(async (id: string) => {
      if (held.has(id)) return null;
      held.add(id);
      return {
        generation: 1,
        release: async () => {
          held.delete(id);
        },
      };
    }),
  };
  const requestGrant = jest.fn(async (_config, grantType: string) => {
    if (grantType === 'refresh_token') {
      return {
        access_token: 'refreshed-access',
        refresh_token: 'rotated-refresh',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
      };
    }
    return {
      access_token: 'downstream-access',
      refresh_token: 'downstream-refresh',
      expires_in: 3600,
      refresh_token_expires_in: 86400,
    };
  });
  const deps: ScheduledOboServiceDeps = {
    previewKey: 'preview-secret',
    tokens: {
      findToken: store.findToken,
      listTokens: store.listTokens,
      createToken: store.createToken,
      updateToken: store.updateToken,
      deleteTokens: store.deleteTokens,
    } as unknown as ScheduledOboServiceDeps['tokens'],
    flowManager: flowManager as unknown as ScheduledOboServiceDeps['flowManager'],
    getUser: jest.fn(async (id) =>
      id === USER_ID ? { ...user } : null,
    ) as unknown as ScheduledOboServiceDeps['getUser'],
    getSchedule: jest.fn(async (id, userId) =>
      id === SCHEDULE_ID && userId === USER_ID ? { ...schedule } : null,
    ),
    isOwnerActive: jest.fn(async () => true),
    getAppConfig: jest.fn(async () => makeAppConfig()),
    ensureConfigServers: jest.fn(async (config) => config as Record<string, ParsedServerConfig>),
    getServerConfigs: jest.fn(async (_userId, config) => config),
    findPluginAuthsByKeys: jest.fn(async () => []),
    getRoleByName: jest.fn(async () => role) as unknown as ScheduledOboServiceDeps['getRoleByName'],
    agentAccess: jest.fn(async () => 'ok' as const),
    getOpenIdConfig: jest.fn(() => ({
      clientMetadata: () => ({ client_id: 'librechat-client' }),
      serverMetadata: () => ({
        issuer: 'https://idp.example.test',
        token_endpoint: 'https://idp.example.test/token',
        authorization_endpoint: 'https://idp.example.test/authorize',
      }),
    })),
    requestGrant: requestGrant as unknown as ScheduledOboServiceDeps['requestGrant'],
    isOboConfigTrusted: jest.fn(async () => true),
    getAgentGraphNodes: jest.fn(async () => [
      {
        id: 'agent-1',
        provider: 'openAI',
        model: 'gpt-4o',
        tools: ['search_mcp_Graph'],
        agent_ids: [],
        edges: [],
      },
    ]) as unknown as ScheduledOboServiceDeps['getAgentGraphNodes'],
    resolveAgentGraphAccess: jest
      .fn()
      .mockResolvedValue({}) as unknown as ScheduledOboServiceDeps['resolveAgentGraphAccess'],
    getModelsConfig: jest.fn(
      async () => ({}),
    ) as unknown as ScheduledOboServiceDeps['getModelsConfig'],
    ...overrides,
  };
  const service = createScheduledOboService(deps);
  return { service, deps, store, flowManager, requestGrant };
}

const target = { mcpServer: SERVER, scopes: SCOPES, url: URL };

async function enroll(service: ReturnType<typeof setup>['service']) {
  const [described] = await service.describeSchedule(USER_ID, SCHEDULE_ID);
  await service.enroll(
    USER_ID,
    SCHEDULE_ID,
    SERVER,
    'live-session-assertion',
    described.scopes,
    described.binding,
  );
  return described;
}

describe('scheduled OBO grants', () => {
  it('describes an allowlisted, agent-selected OBO server with a keyed preview binding', async () => {
    const { service } = setup();
    const targets = await service.describeSchedule(USER_ID, SCHEDULE_ID);
    expect(targets).toEqual([
      {
        server: SERVER,
        url: URL,
        scopes: SCOPES,
        binding: expect.stringMatching(/^[a-f0-9]{64}$/),
        enrolled: false,
      },
    ]);
  });

  it('lists nothing when the operator has not allowlisted the server', async () => {
    const { service } = setup({
      getAppConfig: jest.fn(async () =>
        makeAppConfig({ schedules: { use: true, oboServers: [] } }),
      ),
    });
    await expect(service.describeSchedule(USER_ID, SCHEDULE_ID)).resolves.toEqual([]);
    const provider = await service.resolve(user, { context: tenantContext, target });
    await expect(provider!()).rejects.toMatchObject({
      reason: 'missing_upstream_provider',
      retryable: false,
    });
  });

  it('enrolls a downstream OBO refresh grant encrypted at rest', async () => {
    const { service, store, requestGrant } = setup();
    const described = await enroll(service);
    expect(described.enrolled).toBe(false);
    expect(requestGrant).toHaveBeenCalledWith(
      expect.anything(),
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      {
        assertion: 'live-session-assertion',
        requested_token_use: 'on_behalf_of',
        scope: `${SCOPES} offline_access`,
      },
    );
    const [row] = [...store.rows.values()];
    expect(row.type).toBe(SCHEDULED_OBO_TOKEN_TYPE);
    expect(row.identifier).toBe(`schedule-obo:${SCHEDULE_ID}:${SERVER}`);
    expect(row.token).not.toContain('downstream-refresh');
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect((await service.describeSchedule(USER_ID, SCHEDULE_ID))[0].enrolled).toBe(true);
  });

  it('rejects a provider response without a refresh token and stores nothing', async () => {
    const { service, store } = setup({
      requestGrant: jest.fn(async () => ({ access_token: 'only-access', expires_in: 3600 })),
    });
    const [described] = await service.describeSchedule(USER_ID, SCHEDULE_ID);
    await expect(
      service.enroll(
        USER_ID,
        SCHEDULE_ID,
        SERVER,
        'assertion',
        described.scopes,
        described.binding,
      ),
    ).rejects.toMatchObject({ reason: 'missing_upstream_provider', retryable: false });
    expect(store.rows.size).toBe(0);
  });

  it('rejects enrollment when the previewed binding no longer matches', async () => {
    const { service, store, requestGrant } = setup();
    const [described] = await service.describeSchedule(USER_ID, SCHEDULE_ID);
    await expect(
      service.enroll(USER_ID, SCHEDULE_ID, SERVER, 'assertion', described.scopes, '0'.repeat(64)),
    ).rejects.toMatchObject({ reason: 'missing_upstream_provider' });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });

  it('returns the stored downstream access token without another OBO exchange', async () => {
    const { service, requestGrant } = setup();
    await enroll(service);
    const provider = await service.resolve(user, { context: tenantContext, target });
    expect(provider).toBeDefined();
    await expect(provider!()).resolves.toMatchObject({
      scheduledObo: true,
      access_token: 'downstream-access',
    });
    expect(requestGrant).toHaveBeenCalledTimes(1);
  });

  it('allows a paused schedule only for activation or a trusted manual run', async () => {
    const { service, deps } = setup();
    await enroll(service);
    (deps.getSchedule as jest.Mock).mockImplementation(async (id, userId) =>
      id === SCHEDULE_ID && userId === USER_ID ? { ...schedule, enabled: false } : null,
    );
    const call = async (options: { stage?: 'activation'; manual?: boolean } = {}) => {
      const provider = await service.resolve(user, {
        context: tenantContext,
        target,
        ...options,
      });
      return provider!();
    };
    await expect(call()).rejects.toMatchObject({ reason: 'missing_upstream_provider' });
    await expect(call({ stage: 'activation' })).resolves.toMatchObject({
      scheduledObo: true,
      access_token: 'downstream-access',
    });
    await expect(call({ manual: true })).resolves.toMatchObject({
      scheduledObo: true,
      access_token: 'downstream-access',
    });
  });

  it('uses a host-selected grant provider per target and binds enrollment to its client', async () => {
    const customExchange = jest.fn(async () => ({
      access_token: 'custom-downstream',
      refresh_token: 'custom-refresh',
      expires_in: 3600,
      refresh_token_expires_in: 86400,
    }));
    const customRefresh = jest.fn(async () => ({
      access_token: 'custom-refreshed',
      refresh_token: 'custom-rotated',
      expires_in: 3600,
      refresh_token_expires_in: 86400,
    }));
    const customProvider = {
      clientId: 'custom-client',
      issuer: 'https://custom-idp.example.test',
      tokenEndpoint: 'https://custom-idp.example.test/token',
      authorizationEndpoint: 'https://custom-idp.example.test/authorize',
      exchange: customExchange,
      refresh: customRefresh,
    };
    const getGrantProvider = jest.fn(async (target: { mcpServer: string }) =>
      target.mcpServer === SERVER ? customProvider : null,
    );
    const { service, deps, store, requestGrant } = setup({ getGrantProvider });
    await enroll(service);
    expect(getGrantProvider).toHaveBeenCalledWith({
      mcpServer: SERVER,
      scopes: SCOPES,
      url: URL,
    });
    expect(customExchange).toHaveBeenCalledWith(
      'live-session-assertion',
      `${SCOPES} offline_access`,
    );
    expect(requestGrant).not.toHaveBeenCalled();
    const [row] = [...store.rows.values()];
    const stored = JSON.parse(await decryptV2(row.token));
    expect(stored.client_id).toBe('custom-client');
    expect(stored.issuer).toBe('https://custom-idp.example.test');

    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    try {
      const provider = await service.resolve(user, { context: tenantContext, target });
      await expect(provider!()).resolves.toMatchObject({
        scheduledObo: true,
        access_token: 'custom-refreshed',
      });
      expect(customRefresh).toHaveBeenCalledWith('custom-refresh', SCOPES, undefined);
      expect(requestGrant).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }

    getGrantProvider.mockResolvedValueOnce({ ...customProvider, clientId: 'other-client' });
    const changed = await service.resolve(user, { context: tenantContext, target });
    await expect(changed!()).rejects.toMatchObject({
      reason: 'missing_upstream_provider',
      retryable: false,
    });
    expect(deps.getGrantProvider).toBe(getGrantProvider);
  });

  it('falls back to the default OpenID provider when a host selector returns nothing', async () => {
    const getGrantProvider = jest.fn(async () => undefined);
    const { service, requestGrant, store } = setup({ getGrantProvider });
    await enroll(service);
    expect(requestGrant).toHaveBeenCalledWith(
      expect.anything(),
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      expect.objectContaining({
        assertion: 'live-session-assertion',
        scope: `${SCOPES} offline_access`,
      }),
    );
    const [row] = [...store.rows.values()];
    const stored = JSON.parse(await decryptV2(row.token));
    expect(stored.client_id).toBe('librechat-client');
  });

  it('refreshes an expired grant through the refresh-token grant and persists rotation', async () => {
    const { service, requestGrant, store } = setup();
    await enroll(service);
    const start = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(start + 2 * 60 * 60 * 1000);
    try {
      const provider = await service.resolve(user, { context: tenantContext, target });
      await expect(provider!()).resolves.toMatchObject({
        scheduledObo: true,
        access_token: 'refreshed-access',
      });
      expect(requestGrant).toHaveBeenLastCalledWith(
        expect.anything(),
        'refresh_token',
        { refresh_token: 'downstream-refresh', scope: SCOPES },
        undefined,
      );
      const [row] = [...store.rows.values()];
      expect(row.token).not.toContain('rotated-refresh');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('retires the grant when the provider rejects its refresh token', async () => {
    const rejected = Object.assign(new Error('invalid_grant'), { error: 'invalid_grant' });
    const requestGrant = jest
      .fn()
      .mockResolvedValueOnce({
        access_token: 'downstream-access',
        refresh_token: 'downstream-refresh',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
      })
      .mockRejectedValue(rejected);
    const { service, store } = setup({
      requestGrant: requestGrant as unknown as ScheduledOboServiceDeps['requestGrant'],
    });
    await enroll(service);
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    try {
      const provider = await service.resolve(user, { context: tenantContext, target });
      await expect(provider!()).rejects.toMatchObject({
        reason: 'missing_upstream_provider',
        retryable: false,
      });
      expect(store.rows.size).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the grant and returns a retryable failure on a transient refresh error', async () => {
    const { service, store, requestGrant } = setup();
    await enroll(service);
    requestGrant.mockRejectedValueOnce(new Error('upstream timeout'));
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    try {
      const provider = await service.resolve(user, { context: tenantContext, target });
      await expect(provider!()).rejects.toMatchObject({
        reason: 'session_refresh_failed',
        retryable: true,
      });
      expect(store.rows.size).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fails closed when the current server destination drifts from the enrolled binding', async () => {
    const { service, deps } = setup();
    await enroll(service);
    const getServerConfigs = deps.getServerConfigs as jest.Mock;
    getServerConfigs.mockImplementation(async (_userId, config) => ({
      [SERVER]: { ...config[SERVER], url: 'https://evil.example.test/graph' },
    }));
    const provider = await service.resolve(user, { context: tenantContext, target });
    await expect(provider!()).rejects.toMatchObject({
      reason: 'missing_upstream_provider',
      retryable: false,
    });
  });

  it('revokes one server grant and purges every grant for a deleted schedule', async () => {
    const { service, store, deps } = setup();
    await enroll(service);
    await service.revoke(USER_ID, SCHEDULE_ID, SERVER);
    expect(store.rows.size).toBe(0);
    await enroll(service);
    // Schedule deletion hides the row before its grants are cleaned up.
    (deps.getSchedule as jest.Mock).mockResolvedValue(null);
    await service.purgeSchedule(USER_ID, SCHEDULE_ID);
    expect(store.rows.size).toBe(0);
  });

  it('refuses direct token delivery when the resolver is asked for a different owner', async () => {
    const { service } = setup();
    await enroll(service);
    await expect(
      service.resolve({ ...user, id: 'other' } as IUser, { context: tenantContext, target }),
    ).resolves.toBeUndefined();
    await expect(
      service.resolve(user, {
        context: { ...tenantContext, ownerId: 'other' },
        target,
      }),
    ).resolves.toBeUndefined();
  });
});
