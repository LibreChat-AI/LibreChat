import { PermissionBits, ResourceType, appendAgentIdSuffix } from 'librechat-data-provider';
import type { StandingDependencies } from './standing';
import type { MCPKeepAccess } from './questions';
import { capabilityStore, generateCapabilityCheck } from '~/middleware/capabilities';
import { withStanding } from './standing';

const keep: MCPKeepAccess = {
  callId: 'call',
  agentId: 'agent_one',
  rounds: 5,
  maxMs: 1_000,
  maxCalls: 5,
  maxResultBytes: 1_000,
};

function create(more: Partial<Record<keyof StandingDependencies, jest.Mock>> = {}) {
  const mocks = {
    findUser: jest.fn(async () => ({ role: 'EDITOR', idOnTheSource: 'entra' })),
    getAgent: jest.fn(async () => ({ _id: 'object-id' })),
    hasCapability: jest.fn(async () => false),
    canUseServers: jest.fn(async () => true),
    checkPermission: jest.fn(async () => true),
    getEffectivePermissions: jest.fn(async () => 0),
    ...more,
  };
  return { mocks, deps: mocks as unknown as StandingDependencies };
}

const ask = (deps: StandingDependencies, access = keep) =>
  withStanding({ keep: access }, 'person', deps)?.keep?.isAllowed?.();

describe('whether a person may still use a waiting call', () => {
  it('reads the account, the role and the access to the agent again', async () => {
    const { deps, mocks } = create();
    await expect(ask(deps)).resolves.toBe(true);
    expect(mocks.canUseServers).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'person', role: 'EDITOR' }),
    );
    expect(mocks.checkPermission).toHaveBeenCalledWith({
      userId: 'person',
      role: 'EDITOR',
      idOnTheSource: 'entra',
      resourceType: ResourceType.AGENT,
      resourceId: 'object-id',
      requiredPermission: PermissionBits.VIEW,
    });
  });

  it.each([
    ['the account is gone', { findUser: jest.fn(async () => null) }],
    ['the agent is gone', { getAgent: jest.fn(async () => null) }],
    ['the role may not use servers', { canUseServers: jest.fn(async () => false) }],
    ['the agent is no longer shared', { checkPermission: jest.fn(async () => false) }],
  ])('says no when %s', async (_name, more) => {
    await expect(ask(create(more).deps)).resolves.toBe(false);
  });

  it('lets somebody who manages all agents use one that is not shared with them', async () => {
    const { deps } = create({
      hasCapability: jest.fn(async () => true),
      checkPermission: jest.fn(async () => false),
    });
    await expect(ask(deps)).resolves.toBe(true);
  });

  it('notices that somebody no longer manages all agents, whatever the request remembers', async () => {
    let isManager = true;
    const { hasCapability } = generateCapabilityCheck({
      getUserPrincipals: async () => [],
      hasCapabilityForPrincipals: async () => isManager,
    });
    const { deps } = create({
      hasCapability: jest.fn(hasCapability),
      checkPermission: jest.fn(async () => false),
    });
    await capabilityStore.run({ principals: new Map(), results: new Map() }, async () => {
      await expect(ask(deps)).resolves.toBe(true);
      isManager = false;
      await expect(ask(deps)).resolves.toBe(false);
    });
  });

  it('finds the saved agent of a second one in the same chat', async () => {
    const { deps, mocks } = create();
    await expect(
      ask(deps, { ...keep, agentId: appendAgentIdSuffix('agent_one', 1) }),
    ).resolves.toBe(true);
    expect(mocks.getAgent).toHaveBeenCalledWith({ id: 'agent_one' });
  });

  describe('of a run over the API', () => {
    const remote: MCPKeepAccess = { ...keep, resourceType: ResourceType.REMOTE_AGENT };
    const grant = (type: ResourceType, bits: number) => ({
      getEffectivePermissions: jest.fn(async ({ resourceType }) =>
        resourceType === type ? bits : 0,
      ),
      checkPermission: jest.fn(async () => type === ResourceType.AGENT),
    });

    it.each([
      ['shared for the API', ResourceType.REMOTE_AGENT, PermissionBits.VIEW, true],
      ['shared for the chat only', ResourceType.AGENT, PermissionBits.VIEW, false],
      ['their own', ResourceType.AGENT, PermissionBits.SHARE, true],
    ])('follows the access to agents over the API: %s', async (_name, type, bits, allowed) => {
      const { deps, mocks } = create(grant(type, bits));
      await expect(ask(deps, remote)).resolves.toBe(allowed);
      expect(mocks.checkPermission).not.toHaveBeenCalled();
    });

    it('says no when the agent is gone', async () => {
      const shared = grant(ResourceType.REMOTE_AGENT, PermissionBits.VIEW);
      const { deps } = create({ ...shared, getAgent: jest.fn(async () => null) });
      await expect(ask(deps, remote)).resolves.toBe(false);
    });
  });

  it.each(['ephemeral', undefined])('asks about no agent for %s', async (agentId) => {
    const { deps, mocks } = create();
    await expect(ask(deps, { ...keep, agentId })).resolves.toBe(true);
    expect(mocks.getAgent).not.toHaveBeenCalled();
    expect(mocks.checkPermission).not.toHaveBeenCalled();
  });

  it('leaves a call alone that cannot be kept', () => {
    const { deps } = create();
    expect(withStanding(undefined, 'person', deps)).toBeUndefined();
    const question = {};
    expect(withStanding(question, 'person', deps)).toBe(question);
  });
});
