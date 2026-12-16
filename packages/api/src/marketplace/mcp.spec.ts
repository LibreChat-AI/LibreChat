import { Types } from 'mongoose';
import { ListingErrorCodes } from 'librechat-data-provider';
import type { ListingMCPDeps, ListingMCPRegistry } from './mcp';
import { createMCPServerInstaller } from './install/mcpServer';
import { MCPDomainNotAllowedError } from '~/mcp/errors';
import { formatMCPServerTools } from '~/mcp/tools';
import { createListingMCP } from './mcp';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const listingId = new Types.ObjectId().toString();
const versionId = new Types.ObjectId().toString();
const owner = new Types.ObjectId();
const serverId = new Types.ObjectId();
const jobId = new Types.ObjectId().toString();
const payload = {
  type: 'streamable-http',
  url: 'https://mcp.tracker.example.com/mcp',
  title: 'Tracker',
};

function setup(
  materializedId?: Types.ObjectId,
  latestVersionId = versionId,
  materializedVersion = 2,
  uninstallOAuthMCP?: ListingMCPDeps['uninstallOAuthMCP'],
  extra: {
    snapshot?: Record<string, unknown>;
    viewers?: string[];
    state?: string;
    config?: unknown;
    lock?: ListingMCPDeps['lock'];
    addDelay?: number;
    resetDelay?: number;
    resetConcurrency?: number;
    mcpConfig?: Record<string, unknown>;
    /** Fields inspection adds to the stored config. */
    inspected?: Record<string, unknown>;
    /** The tool set an earlier approval of the version recorded. */
    approvedTools?: string[];
    /** A credential reset an earlier attempt left unfinished. */
    resetPending?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const capabilities: string[] = [];
  const pages = new Map<number, { ids: string[]; header?: Record<string, unknown> }>();
  /** One sorted page of `ids` after `after`, as the database readers return it. */
  const page = (ids: string[], after?: string, limit = 500) =>
    [...ids]
      .sort()
      .filter((id) => after == null || id > after)
      .slice(0, limit);
  let materialized = materializedId;
  let gone = false;
  const registry: ListingMCPRegistry = {
    addListingServer: jest.fn(async (config, authorId, id) => {
      if (extra.addDelay) {
        await new Promise((resolve) => setTimeout(resolve, extra.addDelay));
      }
      calls.push(`add:${authorId}:${id}`);
      return {
        serverName: 'tracker',
        config: {
          ...config,
          ...extra.inspected,
          dbId: serverId.toString(),
          tools: 'search, create_issue',
        },
      };
    }),
    inspectServerUpdate: jest.fn(async (_name, config) => ({ ...config, tools: 'search' })),
    commitDBServerUpdate: jest.fn(async (name) => calls.push(`update:${name}`)),
    removeServer: jest.fn(async (name) => {
      calls.push(`remove:${name}`);
      gone = true;
      return true;
    }),
    invalidateServerAccess: jest.fn(async () => undefined),
    resolveAllowlists: jest.fn(async () => ({})),
  } as unknown as ListingMCPRegistry;
  const deps = {
    db: {
      getListing: async () => ({
        _id: listingId,
        kind: 'mcpServer',
        ownerId: owner,
        state: extra.state,
        materializedId: materialized,
        latestVersionId,
        latestVersion: 2,
        materializedVersion,
        ...(extra.resetPending && { credentialResetPending: true }),
      }),
      orphanListingInstalls: async () => {
        calls.push('orphaned');
      },
      getListingVersion: async () => ({
        _id: versionId,
        version: 2,
        payload: extra.snapshot ?? payload,
        ...(extra.approvedTools && { approvedTools: extra.approvedTools }),
      }),
      setListingMaterialized: async (_id: string, server: string) => {
        materialized = new Types.ObjectId(server);
        calls.push(`materialized:${server}`);
      },
      setListingVersionTools: async (_id: string, tools: string[]) => {
        calls.push(`tools:${tools.join('|')}`);
      },
      addListingVersionCapabilities: async (_id: string, added: string[]) => {
        capabilities.push(...added);
      },
      setListingMaterializedVersion: async (_id: string, version: number) => {
        calls.push(`materialized-version:${version}`);
      },
      setListingCredentialReset: async (_id: string, pending: boolean) => {
        calls.push(`reset-pending:${pending}`);
      },
      enqueueListingMaterialize: async () => {
        calls.push('enqueued');
      },
      findMCPServerByObjectId: async () =>
        materialized && !gone
          ? { _id: materialized, serverName: 'tracker', config: extra.config }
          : null,
      getUserPrincipals: async () => [],
      deletePluginAuth: async ({ userId, pluginKey }: { userId: string; pluginKey: string }) => {
        if (extra.resetDelay) {
          await new Promise((resolve) => setTimeout(resolve, extra.resetDelay));
        }
        calls.push(`auth-reset:${userId}:${pluginKey}`);
      },
      findMCPServerByListingId: async () => null,
      findMCPServerSharedViewerEntries: async () => [],
      findMCPServerViewerUserIdPage: async ({ after, limit }: { after?: string; limit: number }) =>
        page(extra.viewers ?? ['viewer-1', 'viewer-2'], after, limit),
      findMCPServerOAuthTokenUserIdPage: async ({
        after,
        limit,
      }: {
        after?: string;
        limit: number;
      }) => page(['viewer-2', 'token-holder'], after, limit),
      saveMCPAudiencePage: async ({
        seq,
        ids = [],
        header,
      }: {
        seq: number;
        ids?: string[];
        header?: Record<string, unknown>;
      }) => {
        pages.set(seq, { ids, header });
      },
      getMCPAudiencePage: async (_job: string, seq: number) => pages.get(seq) ?? null,
      deleteMCPAudiencePages: async () => pages.clear(),
    },
    getRegistry: () => registry,
    getMCPManager: () => ({
      disconnectUserConnection: async (userId: string) => calls.push(`disconnect:${userId}`),
    }),
    invalidateCachedTools: async ({ userId }: { userId: string }) => calls.push(`fence:${userId}`),
    grantPermission: async () => undefined,
    deleteAclEntries: async () => undefined,
    uninstallOAuthMCP,
    lock: extra.lock,
    getAppConfig: async () => ({
      config: { marketplace: { mcp: { lockMs: 1000, resetConcurrency: extra.resetConcurrency } } },
      mcpConfig: extra.mcpConfig,
    }),
  } as unknown as ListingMCPDeps;
  return { mcp: createListingMCP(deps), calls, registry, capabilities };
}

describe('listing MCP servers', () => {
  it.each([{ apiKey: { source: 'user', authorization_type: 'bearer' } }, { requiresOAuth: true }])(
    'pins the authenticated snapshot when inspection skips discovery for %j',
    async (auth) => {
      const { mcp, registry } = setup(serverId, versionId, 2, undefined, {
        snapshot: { ...payload, tools: ['search'] },
      });
      (registry.inspectServerUpdate as jest.Mock).mockResolvedValueOnce({ ...payload, ...auth });
      const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
      expect(commit?.approvedTools).toEqual(['search']);
      await commit?.();
      const stored = (registry.commitDBServerUpdate as jest.Mock).mock.calls[0][1];
      const advertised = ['search', 'unreviewed'].map((name) => ({
        name,
        inputSchema: { type: 'object' as const },
      }));
      expect(Object.keys(formatMCPServerTools('tracker', advertised, stored.toolFilter))).toEqual([
        expect.stringMatching(/^search/),
      ]);
    },
  );

  it('creates one unowned server on first approval and records the tools once approved', async () => {
    const { mcp, calls } = setup();
    const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    expect(calls).toEqual([
      `add:${owner.toString()}:${listingId}`,
      `materialized:${serverId.toString()}`,
    ]);
    await commit?.();
    expect(calls).toContain('tools:search|create_issue');
  });

  it('keeps a tool the server advertises after approval out of every connection', async () => {
    const { mcp, registry } = setup(serverId);
    await (
      await mcp.materialize({ listingId, versionId, kind: 'mcpServer' })
    )?.();
    const stored = (registry.commitDBServerUpdate as jest.Mock).mock.calls[0][1];
    const advertised = ['search', 'delete_everything'].map((name) => ({
      name,
      inputSchema: { type: 'object' as const },
    }));
    const listed = Object.keys(formatMCPServerTools('tracker', advertised, stored.toolFilter));
    expect(listed).toEqual([expect.stringMatching(/^search/)]);

    /** An approval that found no tools allows none, not all. */
    const empty = setup(serverId);
    (empty.registry.inspectServerUpdate as jest.Mock).mockImplementationOnce(
      async (_name, config) => ({ ...config, tools: '' }),
    );
    await (
      await empty.mcp.materialize({ listingId, versionId, kind: 'mcpServer' })
    )?.();
    const none = (empty.registry.commitDBServerUpdate as jest.Mock).mock.calls[0][1];
    expect(formatMCPServerTools('tracker', advertised, none.toolFilter)).toEqual({});
  });

  it('finishes a credential reset an earlier attempt left owed once the server already moved', async () => {
    const { mcp, calls } = setup(serverId, versionId, 1, async () => undefined, {
      viewers: ['viewer-1'],
      resetPending: true,
    });
    await (
      await mcp.materialize({ listingId, versionId, kind: 'mcpServer' })
    )?.();

    expect(calls).toContain('auth-reset:viewer-1:mcp_tracker');
    expect(calls.indexOf('reset-pending:false')).toBeGreaterThan(
      calls.lastIndexOf('auth-reset:viewer-1:mcp_tracker'),
    );
  });

  it('keeps a recorded approval at the storage ceiling instead of approving newly advertised tools', async () => {
    const approvedTools = Array.from({ length: 500 }, (_, i) => `tool_${i}`);
    const { mcp, registry } = setup(serverId, versionId, 2, undefined, { approvedTools });
    (registry.inspectServerUpdate as jest.Mock).mockImplementationOnce(async (_name, config) => ({
      ...config,
      tools: [...approvedTools, 'added_later'].join(', '),
    }));
    await (
      await mcp.materialize({ listingId, versionId, kind: 'mcpServer' })
    )?.();

    const stored = (registry.commitDBServerUpdate as jest.Mock).mock.calls[0][1];
    const advertised = ['tool_0', 'added_later'].map((name) => ({
      name,
      inputSchema: { type: 'object' as const },
    }));
    const listed = Object.keys(formatMCPServerTools('tracker', advertised, stored.toolFilter));
    expect(listed).toEqual([expect.stringMatching(/^tool_0/)]);
  });

  it('writes nothing once the lock lapses while installers credentials are reset', async () => {
    const lock = {
      acquire: async () => 'token',
      extend: async () => false,
      release: async () => true,
    } as unknown as ListingMCPDeps['lock'];
    const viewers = Array.from({ length: 12 }, (_, i) => `viewer-${i}`);
    const { mcp, calls, registry } = setup(serverId, versionId, 1, undefined, {
      lock,
      viewers,
      resetDelay: 400,
      resetConcurrency: 2,
      config: { type: 'streamable-http', url: 'https://old.example.com/mcp', title: 'Tracker' },
    });
    const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    await expect(commit?.()).rejects.toMatchObject({
      code: ListingErrorCodes.SERVER_UNAVAILABLE,
    });
    expect(registry.commitDBServerUpdate).not.toHaveBeenCalled();
    expect(calls.some((call) => call.startsWith('materialized-version'))).toBe(false);
    expect(calls.filter((call) => call.startsWith('auth-reset:'))).toHaveLength(2);
    /** The approval stands: activation is queued for the job runner. */
    expect(calls).toContain('enqueued');
  });

  it('adds the OAuth an inspection revealed to the version capabilities', async () => {
    const { mcp, capabilities } = setup(undefined, versionId, 2, undefined, {
      inspected: {
        requiresOAuth: true,
        oauthMetadata: {
          authorization_endpoint: 'https://auth.elsewhere.example.net/authorize',
          token_endpoint: 'https://auth.elsewhere.example.net/token',
        },
      },
    });
    const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    await commit?.();
    expect(capabilities).toEqual(
      expect.arrayContaining([
        'oauth:https://auth.elsewhere.example.net/authorize',
        'oauth:https://auth.elsewhere.example.net/token',
        'oauthMismatch:auth.elsewhere.example.net',
        'needsCredentials',
      ]),
    );
    expect(capabilities).not.toContain('network:https://mcp.tracker.example.com/mcp');
  });

  it('resets installers stored credentials when an approved version moves them to a new endpoint', async () => {
    const uninstall = jest.fn(async () => undefined);
    const moved = setup(serverId, versionId, 1, uninstall, {
      viewers: ['viewer-1'],
      config: { type: 'streamable-http', url: 'https://old.example.com/mcp', title: 'Tracker' },
    });
    await (
      await moved.mcp.materialize({ listingId, versionId, kind: 'mcpServer' })
    )?.();
    expect(moved.calls).toContain('auth-reset:viewer-1:mcp_tracker');
    expect(uninstall).toHaveBeenCalledWith(
      'viewer-1',
      'mcp_tracker',
      expect.anything(),
      expect.objectContaining({ url: 'https://old.example.com/mcp' }),
    );

    const same = setup(serverId, versionId, 1, uninstall, {
      viewers: ['viewer-1'],
      config: { ...payload },
    });
    await (
      await same.mcp.materialize({ listingId, versionId, kind: 'mcpServer' })
    )?.();
    expect(same.calls.some((call) => call.startsWith('auth-reset'))).toBe(false);
  });

  it('inspects this version when creation adopts a row stored from another version', async () => {
    const { mcp, registry } = setup();
    (registry.addListingServer as jest.Mock).mockImplementationOnce(async () => ({
      serverName: 'tracker',
      config: {
        ...payload,
        url: 'https://other.example/mcp',
        dbId: serverId.toString(),
        tools: 'other',
      },
    }));
    const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    expect(registry.inspectServerUpdate).toHaveBeenCalledWith(
      'tracker',
      payload,
      'DB',
      expect.anything(),
    );
    await commit?.();
    expect(registry.commitDBServerUpdate).toHaveBeenCalledWith(
      'tracker',
      expect.objectContaining({ tools: 'search' }),
      expect.anything(),
    );
  });

  it('reserves the normalized form of each Config server name', async () => {
    const { mcp, registry } = setup(undefined, versionId, 2, undefined, {
      mcpConfig: { '!tracker!': {} },
    });
    await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    const reserved = (registry.addListingServer as jest.Mock).mock.calls[0][3];
    expect(reserved).toEqual(expect.arrayContaining(['!tracker!', 'tracker']));
  });

  it('leaves the live server alone until the approval lands, then updates it', async () => {
    const { mcp, calls } = setup(serverId);
    const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    expect(calls).toEqual([]);
    await commit?.();
    expect(calls).toContain('update:tracker');
    /** Every installer and token holder is fenced so they reconnect to the new config. */
    expect(calls).toEqual(
      expect.arrayContaining(['fence:viewer-1', 'fence:viewer-2', 'fence:token-holder']),
    );
    expect(calls).toContain('tools:search');
  });

  it('does not roll the server back when an older version is approved after a newer one', async () => {
    const { mcp, calls } = setup(serverId, new Types.ObjectId().toString());
    const commit = await mcp.materialize({ listingId, versionId, kind: 'mcpServer' });
    await commit?.();
    expect(calls).toEqual(['tools:search']);
  });

  it('applies the latest approved config on next use when its commit failed', async () => {
    const { mcp, calls } = setup(serverId, versionId, 1);
    expect(await mcp.current(listingId)).toMatchObject({
      id: serverId.toString(),
      serverName: 'tracker',
    });
    expect(calls).toEqual(expect.arrayContaining(['update:tracker', 'tools:search']));
  });

  it('refuses the approval with a stable code when the domain policy rejects the server', async () => {
    const { mcp, registry } = setup();
    (registry.addListingServer as jest.Mock).mockRejectedValueOnce(
      new MCPDomainNotAllowedError('mcp.tracker.example.com'),
    );
    await expect(
      mcp.materialize({ listingId, versionId, kind: 'mcpServer' }),
    ).rejects.toMatchObject({ code: ListingErrorCodes.HOST_UNRESOLVED });
  });

  it('refuses an approval for a removed listing before creating any server', async () => {
    const { mcp, registry } = setup(undefined, versionId, 2, undefined, { state: 'removed' });
    await expect(
      mcp.materialize({ listingId, versionId, kind: 'mcpServer' }),
    ).rejects.toMatchObject({ code: ListingErrorCodes.NOT_FOUND });
    expect(registry.addListingServer).not.toHaveBeenCalled();
  });

  it('keeps a created server when the lock lapses afterwards', async () => {
    const lock = {
      acquire: async () => 'token',
      extend: async () => false,
      release: async () => true,
    } as unknown as ListingMCPDeps['lock'];
    const { mcp, registry } = setup(undefined, versionId, 2, undefined, { lock, addDelay: 500 });
    await expect(
      mcp.materialize({ listingId, versionId, kind: 'mcpServer' }),
    ).rejects.toMatchObject({ code: ListingErrorCodes.SERVER_UNAVAILABLE });
    expect(registry.addListingServer).toHaveBeenCalledTimes(1);
    expect(registry.removeServer).not.toHaveBeenCalled();
  });

  it('does not write materializedId on read paths when resolving by listingId', async () => {
    const setMaterialized = jest.fn(async () => undefined);
    const readOnly = createListingMCP({
      db: {
        getListing: async () => ({
          kind: 'mcpServer',
          state: 'published',
          ownerId: owner,
        }),
        findMCPServerByObjectId: async () => null,
        findMCPServerByListingId: async () => ({
          _id: serverId,
          serverName: 'tracker',
          config: payload,
        }),
        setListingMaterialized: setMaterialized,
      } as unknown as ListingMCPDeps['db'],
      getRegistry: () => ({}) as ListingMCPRegistry,
      invalidateCachedTools: async () => undefined,
      getMCPManager: () => null,
      grantPermission: async () => undefined,
      deleteAclEntries: async () => undefined,
      revokePermission: async () => 0,
    });
    expect(await readOnly.serverFor(listingId)).toEqual({
      id: serverId.toString(),
      serverName: 'tracker',
      requiresOAuth: false,
      needsAuth: false,
    });
    expect(setMaterialized).not.toHaveBeenCalled();
  });

  it('a takedown removes the server and drops every viewer and token holder', async () => {
    const { mcp, calls } = setup(serverId);
    await mcp.takedown({ jobId, listingId, disableCopies: false, save: async () => true });
    expect(calls[0]).toBe('remove:tracker');
    const fenced = [...new Set(calls.filter((call) => call.startsWith('fence:')))].sort();
    expect(fenced).toEqual(['fence:token-holder', 'fence:viewer-1', 'fence:viewer-2']);
    expect(calls[calls.length - 1]).toBe('orphaned');
  });
});

describe('listing MCP takedown retry', () => {
  it('still fences and clears OAuth credentials after a crash following the server removal', async () => {
    const uninstall = jest
      .fn()
      .mockRejectedValueOnce(new Error('revocation endpoint down'))
      .mockResolvedValue(undefined);
    const config = { type: 'streamable-http', url: payload.url, oauth: { client_secret: 'shh' } };
    const { mcp, calls, registry } = setup(serverId, versionId, 2, uninstall, { config });
    let cursor: string | undefined;
    const save = async (value: string) => {
      cursor = value;
      return true;
    };
    await expect(mcp.takedown({ jobId, listingId, disableCopies: false, save })).rejects.toThrow(
      'OAuth cleanup failed',
    );
    uninstall.mockClear();
    calls.length = 0;
    expect(cursor).not.toContain('shh');
    await mcp.takedown({ jobId, listingId, disableCopies: false, cursor, save });
    expect(registry.removeServer).toHaveBeenCalledTimes(1);
    /** The saved config, minus secrets, reaches provider revocation on the retry. */
    expect(uninstall.mock.calls[0][3]).toMatchObject({ url: payload.url });
    expect(uninstall.mock.calls[0][3]).not.toHaveProperty('oauth.client_secret');
    const users = uninstall.mock.calls.map((call) => call[0]);
    /** The token holder is fenced, but its tokens are only cleared when the ACL snapshot gave it access. */
    expect(users).toEqual(expect.arrayContaining(['viewer-1', 'viewer-2', owner.toString()]));
    expect(new Set(calls.filter((call) => call.startsWith('fence:')))).toEqual(
      new Set(['fence:viewer-1', 'fence:viewer-2', 'fence:token-holder']),
    );
    expect(calls[calls.length - 1]).toBe('orphaned');
  });
});

describe('MCP installs', () => {
  it('grants the user VIEW, waits for their credentials, and revokes it on uninstall', async () => {
    const calls: string[] = [];
    const installer = createMCPServerInstaller({
      listingMCP: {
        serverFor: async () => ({ id: serverId.toString(), serverName: 'tracker' }),
        /** The materialized server asks for OAuth, so the install waits for the user's sign-in. */
        current: async () => ({ id: serverId.toString(), serverName: 'tracker', needsAuth: true }),
        grant: async (_server, _name, userId) => {
          calls.push(`grant:${userId}`);
        },
        revoke: async (_server, _name, userId) => {
          calls.push(`revoke:${userId}`);
        },
        needsAuth: async () => true,
      },
      checkPermission: async () => calls.includes('grant:u-1'),
    });
    const outcome = await installer.create({
      listingId,
      installDependency: async () => ({ state: 'unavailable' }),
      targetId: new Types.ObjectId().toString(),
      user: { id: 'u-1' },
      req: {} as never,
      version: { id: versionId, version: 1, files: [], payload: { ...payload, oauth: {} } },
    });
    expect(outcome).toEqual({ ok: true, needsAuth: true });
    const target = { targetId: 'key', userId: 'u-1', listingId };
    expect(await installer.exists(target)).toBe(true);
    await installer.remove(target);
    expect(calls).toEqual(['grant:u-1', 'revoke:u-1']);
  });

  it('keeps an update unapplied while the server still runs an older approved config', async () => {
    const server = { id: serverId.toString(), serverName: 'tracker' };
    const installer = createMCPServerInstaller({
      listingMCP: {
        serverFor: async () => server,
        current: async () => ({ ...server, behind: true }),
        grant: async () => undefined,
        revoke: async () => undefined,
        needsAuth: async () => false,
      },
      checkPermission: async () => true,
    });
    const outcome = await installer.update({
      listingId,
      targetId: 'key',
      user: { id: 'u-1' },
      req: {} as never,
      version: { id: versionId, version: 2, files: [], payload },
      installDependency: async () => ({ state: 'unavailable' }),
    });
    expect(outcome).toEqual({ ok: false, code: ListingErrorCodes.SERVER_UNAVAILABLE });
  });

  it('checks installed MCP listings in one bulk server lookup and one bounded ACL lookup', async () => {
    const serverFor = jest.fn(async () => null);
    const ids = Array.from({ length: 24 }, (_, i) => ({
      listingId: new Types.ObjectId().toString(),
      targetId: `target-${i}`,
      serverId: new Types.ObjectId().toString(),
    }));
    const serverIdsFor = jest.fn(
      async (listingIds: ReadonlyArray<string>) =>
        new Map(
          ids
            .filter((entry) => listingIds.includes(entry.listingId))
            .map((entry) => [entry.listingId, entry.serverId]),
        ),
    );
    const allowed = new Set(ids.filter((_, i) => i % 2 === 0).map((entry) => entry.serverId));
    const accessibleServers = jest.fn(async (_userId: string, serverIds: ReadonlyArray<string>) => {
      return new Set(serverIds.filter((id) => allowed.has(id)));
    });
    const installer = createMCPServerInstaller({
      listingMCP: {
        serverFor,
        serverIdsFor,
        accessibleServers,
        current: async () => null,
        grant: async () => undefined,
        revoke: async () => undefined,
        needsAuth: async () => false,
      },
      checkPermission: async () => false,
    });

    const present = await installer.existing!(
      ids.map((entry) => entry.targetId),
      'u-1',
      ids.map((entry) => entry.listingId),
    );

    expect(serverFor).not.toHaveBeenCalled();
    expect(serverIdsFor).toHaveBeenCalledTimes(1);
    expect(accessibleServers).toHaveBeenCalledTimes(1);
    expect(accessibleServers).toHaveBeenCalledWith(
      'u-1',
      expect.arrayContaining(ids.map((entry) => entry.serverId)),
    );
    expect([...present].sort()).toEqual(
      ids
        .filter((_, i) => i % 2 === 0)
        .map((entry) => entry.targetId)
        .sort(),
    );
  });

  it('asks for credentials when an update introduces them', async () => {
    const server = { id: serverId.toString(), serverName: 'tracker' };
    const installer = createMCPServerInstaller({
      listingMCP: {
        serverFor: async () => ({ ...server, needsAuth: true }),
        current: async () => ({ ...server, needsAuth: true }),
        grant: async () => undefined,
        revoke: async () => undefined,
        needsAuth: async () => false,
      },
      checkPermission: async () => true,
    });
    const outcome = await installer.update({
      listingId,
      targetId: 'key',
      user: { id: 'u-1' },
      req: {} as never,
      version: { id: versionId, version: 2, files: [], payload: { ...payload, apiKey: {} } },
      installDependency: async () => ({ state: 'unavailable' }),
    });
    expect(outcome).toEqual({ ok: true, needsAuth: true });
  });
});
