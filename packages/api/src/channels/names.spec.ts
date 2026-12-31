import { Types } from 'mongoose';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import { createAgentNameReader } from './names';

describe('createAgentNameReader', () => {
  const _id = new Types.ObjectId();
  const read = (agent: { name?: string | null } | null, permissions: number) => {
    const getEffectivePermissions = jest.fn(async () => permissions);
    const getAgent = async () => agent && { _id, ...agent };
    const name = createAgentNameReader({ getAgent, getEffectivePermissions })('agent_1', 'user-1');
    return { name, getEffectivePermissions };
  };

  it('names an agent to a person who may see it', async () => {
    const { name, getEffectivePermissions } = read({ name: 'Planner' }, PermissionBits.VIEW);
    await expect(name).resolves.toBe('Planner');
    expect(getEffectivePermissions).toHaveBeenCalledWith({
      userId: 'user-1',
      resourceType: ResourceType.AGENT,
      resourceId: _id,
    });
  });

  it.each([
    ['an agent the person may not see', { name: 'Planner' }, 0],
    ['an agent without a name', { name: null }, PermissionBits.VIEW],
    ['an agent that is gone', null, PermissionBits.VIEW],
  ])('says nothing of %s', async (_, agent, permissions) => {
    await expect(read(agent, permissions).name).resolves.toBeUndefined();
  });
});
