import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { MCPServers, ParsedServerConfig } from '~/mcp/types';
import { createProgramStarter, readHostPlace } from './program';
import { createRemotePrograms } from './recovery';

const program = { type: 'stdio' as const, command: 'node', args: [] };
const servers: MCPServers = {
  broken: program,
  fine: program,
  remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
};

let host: Server;
let status: number;
let asked: number;

beforeEach(async () => {
  status = 200;
  asked = 0;
  host = createServer((_req, res) => {
    asked++;
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  host.closeAllConnections();
  await new Promise((resolve) => host.close(resolve));
});

/** A registry in which `broken` works from the given try on. */
function setup(worksFrom: number) {
  let tries = 0;
  const configs: Record<string, ParsedServerConfig> = {
    broken: { ...program, source: 'yaml', inspectionFailed: true },
    fine: { ...program, source: 'yaml' },
    remote: {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      source: 'yaml',
      inspectionFailed: true,
    },
  };
  const registry = {
    getServerConfig: jest.fn(async (name: string) => configs[name]),
    recoverServerConfig: jest.fn(async (name: string) => {
      if (++tries < worksFrom) return undefined;
      return (configs[name] = { ...program, source: 'yaml' });
    }),
  };
  const publish = jest.fn(async () => undefined);
  const { port } = host.address() as AddressInfo;
  const place = readHostPlace({
    host: { url: `http://127.0.0.1:${port}`, token: 'token' },
    programPingMs: 1000,
    programIdleMs: 3000,
  });
  const programs = createRemotePrograms(place, createProgramStarter(place), 1);
  const recover = () => programs.recover({ servers, registry, publish });
  return { registry, publish, recover };
}

describe('programs that were asked for before the agent host was up', () => {
  it('come back once it is ready, without the ones that run and the servers it does not run', async () => {
    status = 503;
    const { registry, publish, recover } = setup(1);
    const done = recover();
    while (asked < 3) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(registry.recoverServerConfig).not.toHaveBeenCalled();
    status = 200;
    await done;

    expect(registry.recoverServerConfig.mock.calls.map(([name]) => name)).toEqual(['broken']);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('are tried again while an older host still answers', async () => {
    const { registry, publish, recover } = setup(3);
    await recover();
    expect(registry.recoverServerConfig).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('are given up when they do not start there either', async () => {
    const { registry, publish, recover } = setup(Infinity);
    await recover();
    expect(registry.recoverServerConfig).toHaveBeenCalledTimes(8);
    expect(publish).not.toHaveBeenCalled();
  });

  it('cost nothing when all of them started', async () => {
    const { registry, recover } = setup(1);
    registry.getServerConfig.mockResolvedValue({ ...program, source: 'yaml' });
    await recover();
    expect(asked).toBe(0);
  });

  it('do not stop the app when the registry fails', async () => {
    const { registry, recover } = setup(1);
    registry.getServerConfig.mockRejectedValue(new Error('no Redis'));
    await expect(recover()).resolves.toBeUndefined();
  });
});
