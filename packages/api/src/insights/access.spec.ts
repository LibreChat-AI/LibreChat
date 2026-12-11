import { Types } from 'mongoose';
import { PermissionBits, PrincipalType, SystemRoles } from 'librechat-data-provider';
import type { InsightsAgentAccessDeps } from './access';
import { createInsightsAccessResolver } from './access';

const agentA = { _id: new Types.ObjectId(), id: 'agent-a', name: 'Zulu', tenantId: 'tenant-a' };
const agentB = { _id: new Types.ObjectId(), id: 'agent-b', name: 'Alpha', tenantId: 'tenant-a' };

const createDeps = (enabled = true): jest.Mocked<InsightsAgentAccessDeps> =>
  ({
    isInsightsEnabled: jest.fn().mockReturnValue(enabled),
    getAgents: jest.fn().mockResolvedValue([agentA, agentB]),
    getUserPrincipals: jest
      .fn()
      .mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: new Types.ObjectId() },
        { principalType: PrincipalType.PUBLIC },
      ]),
    hasCapabilityForPrincipals: jest.fn().mockResolvedValue(false),
    findAccessibleResources: jest.fn().mockResolvedValue([]),
  }) as jest.Mocked<InsightsAgentAccessDeps>;

describe('createInsightsAccessResolver', () => {
  it('opens every tenant agent and the whole deployment to an admin by default', async () => {
    const deps = createDeps(false);
    const resolve = createInsightsAccessResolver(deps);

    const result = await resolve({
      id: 'admin-id',
      role: SystemRoles.ADMIN,
      tenantId: 'tenant-a',
    });

    expect(deps.getAgents).toHaveBeenCalledWith(
      { tenantId: 'tenant-a' },
      '_id id name tenantId avatar',
    );
    expect(deps.getUserPrincipals).not.toHaveBeenCalled();
    expect(result).toEqual({
      enabled: true,
      scopes: ['all', 'agents'],
      agents: [
        { id: 'agent-b', name: 'Alpha' },
        { id: 'agent-a', name: 'Zulu' },
      ],
      detailAgentIds: ['agent-b', 'agent-a'],
    });
  });

  it('leaves an admin to ENABLE_INSIGHTS when interface.insights is false', async () => {
    const off = createInsightsAccessResolver(createDeps(false));
    const on = createInsightsAccessResolver(createDeps(true));
    const admin = { id: 'admin-id', role: SystemRoles.ADMIN, tenantId: 'tenant-a' };

    await expect(off(admin, { adminDefault: false })).resolves.toEqual(
      expect.objectContaining({ enabled: false, scopes: [] }),
    );
    await expect(on(admin, { adminDefault: false })).resolves.toEqual(
      expect.objectContaining({ scopes: ['all', 'agents'] }),
    );
  });

  it('keeps Insights off for everyone else until ENABLE_INSIGHTS is on', async () => {
    const deps = createDeps(false);
    deps.hasCapabilityForPrincipals.mockResolvedValue(true);
    const resolve = createInsightsAccessResolver(deps);

    await expect(resolve({ id: 'user-id', role: 'USER', tenantId: 'tenant-a' })).resolves.toEqual({
      enabled: false,
      scopes: [],
      agents: [],
      detailAgentIds: [],
    });
    expect(deps.getUserPrincipals).not.toHaveBeenCalled();
  });

  it('returns every tenant agent with details for a global read:insights grant', async () => {
    const deps = createDeps();
    deps.hasCapabilityForPrincipals.mockResolvedValue(true);
    const resolve = createInsightsAccessResolver(deps);

    const result = await resolve({ id: 'user-id', role: 'USER', tenantId: 'tenant-a' });

    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
    expect(result.scopes).toEqual(['all', 'agents']);
    expect(result.agents).toHaveLength(2);
    expect(new Set(result.detailAgentIds)).toEqual(new Set(['agent-a', 'agent-b']));
  });

  it('gives details for Insights grants, numbers for editing grants and nothing for viewing alone', async () => {
    const agentC = { _id: new Types.ObjectId(), id: 'agent-c', name: 'Mike', tenantId: 'tenant-a' };
    const grants = new Map([
      [PermissionBits.VIEW, [agentA._id, agentB._id, agentC._id]],
      [PermissionBits.EDIT, [agentA._id, agentB._id]],
      [PermissionBits.VIEW | PermissionBits.VIEW_INSIGHTS, [agentA._id]],
    ]);
    const deps = createDeps();
    deps.getAgents.mockResolvedValue([agentA, agentB, agentC]);
    deps.findAccessibleResources.mockImplementation(
      async (_principals, _type, bits) => grants.get(bits) ?? [],
    );

    expect(
      await createInsightsAccessResolver(deps)({ id: 'user-id', tenantId: 'tenant-a' }),
    ).toEqual({
      enabled: true,
      scopes: ['agents'],
      agents: [
        { id: 'agent-b', name: 'Alpha' },
        { id: 'agent-a', name: 'Zulu' },
      ],
      detailAgentIds: ['agent-a'],
    });
    const queriedTypes = deps.findAccessibleResources.mock.calls.flatMap(([principals]) =>
      principals.map(({ principalType }) => principalType),
    );
    expect(queriedTypes).not.toContain(PrincipalType.PUBLIC);
  });

  it('gives numbers for viewing and editing grants that separate rows hold between them', async () => {
    const agentC = { _id: new Types.ObjectId(), id: 'agent-c', name: 'Mike', tenantId: 'tenant-a' };
    const grants = new Map([
      [PermissionBits.VIEW, [agentB._id]],
      [PermissionBits.EDIT, [agentB._id, agentC._id]],
    ]);
    const deps = createDeps();
    deps.getAgents.mockResolvedValue([agentA, agentB, agentC]);
    deps.findAccessibleResources.mockImplementation(
      async (_principals, _type, bits) => grants.get(bits) ?? [],
    );

    expect(
      await createInsightsAccessResolver(deps)({ id: 'user-id', tenantId: 'tenant-a' }),
    ).toEqual({
      enabled: true,
      scopes: ['agents'],
      agents: [{ id: 'agent-b', name: 'Alpha' }],
      detailAgentIds: [],
    });
  });

  it('returns no agents without a global or per-agent grant', async () => {
    const deps = createDeps();
    const resolve = createInsightsAccessResolver(deps);

    await expect(resolve({ id: 'user-id', role: 'USER', tenantId: 'tenant-a' })).resolves.toEqual({
      enabled: true,
      scopes: [],
      agents: [],
      detailAgentIds: [],
    });
  });

  it.each([
    'getAgents',
    'getUserPrincipals',
    'hasCapabilityForPrincipals',
    'findAccessibleResources',
  ] as const)(
    'propagates %s failures instead of returning a broader access result',
    async (method) => {
      const deps = createDeps();
      const error = new Error('lookup failed');
      deps[method].mockRejectedValueOnce(error);
      await expect(
        createInsightsAccessResolver(deps)({ id: 'user-id', tenantId: 'tenant-a' }),
      ).rejects.toBe(error);
    },
  );
});
