import { Types } from 'mongoose';
import { PermissionBits, PrincipalType, ResourceType, SystemRoles } from 'librechat-data-provider';
import { createInsightsAccessResolver, type InsightsAgentAccessDeps } from './access';

const agentA = { _id: new Types.ObjectId(), id: 'agent-a', name: 'Zulu', tenantId: 'tenant-a' };
const agentB = { _id: new Types.ObjectId(), id: 'agent-b', name: 'Alpha', tenantId: 'tenant-a' };

const createDeps = (enabled = true): jest.Mocked<InsightsAgentAccessDeps> =>
  ({
    isInsightsEnabled: jest.fn().mockReturnValue(enabled),
    getAgents: jest.fn().mockResolvedValue([agentA, agentB]),
    getRoleByName: jest.fn().mockResolvedValue({ permissions: { AGENTS: { USE: true } } }),
    getEffectivePermissions: jest.fn().mockResolvedValue(PermissionBits.VIEW),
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
    });
    expect(deps.getUserPrincipals).not.toHaveBeenCalled();
  });

  it('returns every tenant agent for a global read:insights grant', async () => {
    const deps = createDeps();
    deps.hasCapabilityForPrincipals.mockResolvedValue(true);
    const resolve = createInsightsAccessResolver(deps);

    const result = await resolve({ id: 'user-id', role: 'USER', tenantId: 'tenant-a' });

    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
    expect(result.scopes).toEqual(['all', 'agents']);
    expect(result.agents).toHaveLength(2);
  });

  it('requires VIEW and VIEW_INSIGHTS on the same non-public ACL entry', async () => {
    const deps = createDeps();
    deps.findAccessibleResources.mockResolvedValue([agentA._id]);
    const resolve = createInsightsAccessResolver(deps);

    const result = await resolve({ id: 'user-id', role: 'USER', tenantId: 'tenant-a' });

    expect(deps.findAccessibleResources).toHaveBeenCalledWith(
      [expect.objectContaining({ principalType: PrincipalType.USER })],
      ResourceType.AGENT,
      PermissionBits.VIEW | PermissionBits.VIEW_INSIGHTS,
      [agentA._id, agentB._id],
    );
    expect(result).toEqual({
      enabled: true,
      scopes: ['agents'],
      agents: [{ id: 'agent-a', name: 'Zulu' }],
    });
  });

  it('returns no agents without a global or per-agent grant', async () => {
    const deps = createDeps();
    const resolve = createInsightsAccessResolver(deps);

    await expect(resolve({ id: 'user-id', role: 'USER', tenantId: 'tenant-a' })).resolves.toEqual({
      enabled: true,
      scopes: [],
      agents: [],
    });
  });
});
