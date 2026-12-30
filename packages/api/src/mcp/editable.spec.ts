import { PermissionBits } from 'librechat-data-provider';
import type { EditableServersDeps } from './editable';
import type { ParsedServerConfig } from '~/mcp/types';
import { createEditableServers } from './editable';

const user = { id: 'ann', role: 'USER' };
const base: ParsedServerConfig = { type: 'sse', url: 'https://docs.example.com' };
const servers: Record<string, ParsedServerConfig> = {
  operator: { ...base, source: 'yaml' },
  own: { ...base, source: 'user' },
  plugin: { ...base, source: 'user', pluginId: 'p1' },
  edited: { ...base, source: 'user', dbId: 'a' },
  viewed: { ...base, source: 'user', dbId: 'b' },
};

function setup({ managesAll = false, rights }: { managesAll?: boolean; rights?: Error } = {}) {
  const deps = {
    logger: { warn: jest.fn() },
    hasCapability: jest.fn(async () => managesAll),
    getResourcePermissionsMap: jest.fn(async () => {
      if (rights) {
        throw rights;
      }
      return new Map([
        ['a', PermissionBits.VIEW | PermissionBits.EDIT],
        ['b', PermissionBits.VIEW],
      ]);
    }),
  } satisfies EditableServersDeps;
  const find = createEditableServers(deps);
  const editable = async (...input: Parameters<typeof find>) =>
    [...(await find(...input))].filter(([, can]) => can).map(([name]) => name);
  return { ...deps, editable };
}

describe('createEditableServers', () => {
  it('goes by the rights on a stored server', async () => {
    expect(await setup().editable(user, servers)).toEqual(['own', 'edited']);
  });

  it('never lets the server of a plugin be edited, also by who manages all others', async () => {
    const { editable } = setup({ managesAll: true });
    expect(await editable(user, servers)).toEqual(['operator', 'own', 'edited', 'viewed']);
  });

  it('gives no right to a stored server when a check fails', async () => {
    const { editable, hasCapability, logger } = setup({ rights: new Error('away') });
    hasCapability.mockRejectedValueOnce(new Error('away'));
    expect(await editable(user, servers)).toEqual(['own']);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('reads nothing for a list without stored servers where the caller says so', async () => {
    const { editable, hasCapability } = setup();
    const { own, plugin } = servers;
    const options = { skipCapabilityWithoutDbIds: true };
    expect(await editable(user, { own, plugin }, options)).toEqual(['own']);
    expect(hasCapability).not.toHaveBeenCalled();
    await editable(user, { own, plugin });
    expect(hasCapability).toHaveBeenCalledTimes(1);
  });
});
