import type { FailedServers, HostPrograms } from '~/agents/host/recovery';
import type { LCAvailableTools, MCPServers } from './types';
import { publishAppTools } from './publish';
import * as needs from './programs/needs';

const servers: MCPServers = { echo: { type: 'stdio', command: 'node', args: [] } };
const registry: FailedServers = {
  getServerConfig: async () => undefined,
  recoverServerConfig: async () => undefined,
};
const tool: LCAvailableTools = {
  echo: { type: 'function', function: { name: 'echo', parameters: { type: 'object' } } },
};

function setup() {
  const steps: string[] = [];
  const manager = {
    getAppToolFunctions: jest.fn(async (): Promise<LCAvailableTools | null> => tool),
    connectAppServers: jest.fn(async () => void steps.push('connect')),
  };
  const merge = jest.fn(async (_tools: LCAvailableTools) => void steps.push('merge'));
  const programs = {
    place: 'somewhere',
    start: jest.fn(),
    recover: jest.fn(async (_recovery: Parameters<HostPrograms['recover']>[0]) => undefined),
  };
  return { steps, manager, merge, programs, given: { servers, manager, merge } };
}

describe('the tools of shared servers', () => {
  it('are published before the lasting connections open', async () => {
    const { steps, merge, given } = setup();
    const read = jest.fn(() => registry);
    expect(await publishAppTools({ ...given, registry: read })).toBe(tool);
    expect(merge).toHaveBeenCalledWith(tool);
    expect(steps).toEqual(['merge', 'connect']);
    expect(read).not.toHaveBeenCalled();
  });

  it('are none when the manager has none', async () => {
    const { manager, merge, given } = setup();
    manager.getAppToolFunctions.mockResolvedValue(null);
    expect(await publishAppTools({ ...given, registry: () => registry })).toEqual({});
    expect(merge).toHaveBeenCalledWith({});
  });

  it('leave the connections to open when they cannot be stored, and the error to the caller', async () => {
    const { manager, merge, programs, given } = setup();
    merge.mockRejectedValue(new Error('no store'));
    await expect(publishAppTools({ ...given, programs, registry: () => registry })).rejects.toThrow(
      'no store',
    );
    expect(manager.connectAppServers).toHaveBeenCalledTimes(1);
    expect(programs.recover).not.toHaveBeenCalled();
  });

  it('come with one report of what their programs need, also where two processes share them', async () => {
    const { programs, given } = setup();
    const report = jest.spyOn(needs, 'reportProgramNeeds').mockImplementation(() => undefined);
    const publish = (more: object) =>
      publishAppTools({ ...given, registry: () => registry, ...more });
    await publish({ sealed: true, programs });
    expect(report).not.toHaveBeenCalled();
    await publish({ programs });
    await publish({ sealed: true });
    expect(report.mock.calls).toEqual([
      [{ servers, place: 'somewhere' }],
      [{ servers, place: undefined }],
    ]);
    report.mockRestore();
  });

  it('are published again by what brings back programs, which the caller does not wait for', async () => {
    const { steps, programs, given } = setup();
    programs.recover.mockReturnValue(new Promise(() => undefined));
    await publishAppTools({ ...given, programs, registry: () => registry });
    const [recovery] = programs.recover.mock.calls[0];
    expect(recovery).toMatchObject({ servers, registry });
    await recovery.publish();
    expect(steps).toEqual(['merge', 'connect', 'merge', 'connect']);
  });
});
