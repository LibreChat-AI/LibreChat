import net from 'node:net';
import Redis from 'ioredis';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import { startRedis } from './outage.helper';

const { spawn } = childProcess;

describe.each([false, true])('Redis outage fixture startup (cluster=%s)', (cluster) => {
  let env: NodeJS.ProcessEnv;
  let dir: string;
  let servers: jest.SpiedFunction<typeof net.createServer>;
  let directories: jest.SpiedFunction<typeof fs.mkdtemp>;
  let disconnect: jest.SpiedFunction<typeof Redis.prototype.disconnect>;
  let spawned: jest.SpiedFunction<typeof childProcess.spawn>;

  beforeAll(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'redis-fixture-test-'));
  });

  beforeEach(() => {
    env = { ...process.env };
    servers = jest.spyOn(net, 'createServer');
    directories = jest.spyOn(fs, 'mkdtemp');
    disconnect = jest.spyOn(Redis.prototype, 'disconnect');
    spawned = jest.spyOn(childProcess, 'spawn');
  });

  afterEach(() => {
    process.env = env;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const expectServersClosed = (minimum = cluster ? 3 : 2): void => {
    expect(servers.mock.calls.length).toBeGreaterThanOrEqual(minimum);
    for (const result of servers.mock.results) {
      if (result.type === 'return') {
        expect(result.value.listening).toBe(false);
      }
    }
  };

  const expectCleanup = async (minimumServers?: number, expectedDisconnects = 1): Promise<void> => {
    expectServersClosed(minimumServers);
    expect(disconnect).toHaveBeenCalledTimes(expectedDisconnects);
    expect(directories).toHaveBeenCalledTimes(1);
    const directory: string = await directories.mock.results[0].value;
    await expect(fs.access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  };

  it('rejects a missing binary promptly and closes its proxy, admin, and directory', async () => {
    const binary = join(dir, 'missing-redis-server');
    process.env.REDIS_SERVER_BIN = binary;
    await expect(startRedis(cluster)).rejects.toThrow(
      `Unable to start Redis (${binary}): spawn ${binary} ENOENT`,
    );
    expect(spawned).toHaveBeenCalledTimes(1);
    await expectCleanup();
  }, 3000);

  it('reports an early exit with its code and stderr without retrying, then cleans up', async () => {
    spawned.mockImplementationOnce((_file, _args, options) =>
      spawn(
        process.execPath,
        ['-e', 'process.stderr.write("fixture startup refused", () => process.exit(23))'],
        options,
      ),
    );
    await expect(startRedis(cluster)).rejects.toThrow(
      'Redis exited before becoming ready (code=23, signal=null): fixture startup refused',
    );
    expect(spawned).toHaveBeenCalledTimes(1);
    await expectCleanup();
  }, 3000);

  it('includes stdout diagnostics when Redis exits early before becoming ready', async () => {
    spawned.mockImplementationOnce((_file, _args, options) =>
      spawn(
        process.execPath,
        ['-e', 'process.stdout.write("Fatal config file error", () => process.exit(1))'],
        options,
      ),
    );
    await expect(startRedis(cluster)).rejects.toThrow(
      'Redis exited before becoming ready (code=1, signal=null): Fatal config file error',
    );
    expect(spawned).toHaveBeenCalledTimes(1);
    await expectCleanup();
  }, 3000);

  it('retries with fresh ports after a bind conflict on stdout, clears stale cluster config, and cleans up if retries exhaust', async () => {
    const bindError =
      '1:M # Warning: Could not create server TCP listening socket 127.0.0.1:1: bind: Address already in use\n';
    const seenPorts: string[] = [];
    const sawStaleClusterConfig: boolean[] = [];
    spawned.mockImplementation((_file, args, options) => {
      const argList = Array.isArray(args) ? args.map(String) : [];
      const flag = cluster ? '--cluster-port' : '--port';
      const idx = argList.indexOf(flag);
      if (idx !== -1) {
        seenPorts.push(argList[idx + 1]);
      }
      const dirArg = argList[argList.indexOf('--dir') + 1];
      const script = cluster
        ? [
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            `const nodes = path.join(${JSON.stringify(dirArg)}, "nodes.conf");`,
            'if (fs.existsSync(nodes)) { process.stderr.write("STALE_NODES_CONF"); }',
            'fs.writeFileSync(nodes, "stale");',
            `process.stdout.write(${JSON.stringify(bindError)}, () => process.exit(1));`,
          ].join('')
        : `process.stdout.write(${JSON.stringify(bindError)}, () => process.exit(1))`;
      const child = spawn(process.execPath, ['-e', script], options);
      child.stderr?.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('STALE_NODES_CONF')) {
          sawStaleClusterConfig.push(true);
        }
      });
      return child;
    });
    await expect(startRedis(cluster)).rejects.toThrow(
      /Redis exited before becoming ready \(code=1, signal=null\):.*bind: Address already in use/,
    );
    expect(spawned).toHaveBeenCalledTimes(5);
    expect(seenPorts).toHaveLength(5);
    expect(sawStaleClusterConfig).toEqual([]);
    await expectCleanup(1 + 5 * (cluster ? 2 : 1), 5);
  }, 5000);

  it('terminates a live child and removes its resources when readiness times out', async () => {
    spawned.mockImplementationOnce((_file, _args, options) =>
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options),
    );
    /** A child that never answers runs the readiness wait out, so the wait is shortened. */
    await expect(startRedis(cluster, { readyTimeoutMs: 250 })).rejects.toThrow(
      'Timed out waiting for Redis state',
    );
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(spawned.mock.results[0].value.signalCode).toBe('SIGTERM');
    await expectCleanup();
  });

  it('keeps proxy and port reservations simultaneously open so assigned ports are pairwise distinct', async () => {
    let proxyPort = 0;
    const activeAtListen: number[] = [];
    const origListen = net.Server.prototype.listen;
    jest.spyOn(net.Server.prototype, 'listen').mockImplementation(function (
      this: net.Server,
      ...listenArgs: Parameters<net.Server['listen']>
    ) {
      const listeningNow = servers.mock.results.filter(
        (result) => result.type === 'return' && result.value.listening,
      ).length;
      activeAtListen.push(listeningNow);
      if (activeAtListen.length === 1) {
        this.once('listening', () => {
          const address = this.address();
          if (address && typeof address !== 'string') {
            proxyPort = address.port;
          }
        });
      }
      return origListen.apply(this, listenArgs);
    });
    spawned.mockImplementationOnce((_file, _args, options) =>
      spawn(process.execPath, ['-e', 'process.exit(23)'], options),
    );
    await expect(startRedis(cluster)).rejects.toThrow('Redis exited before becoming ready');
    expect(activeAtListen).toEqual(cluster ? [0, 1, 2] : [0, 1]);
    const args = spawned.mock.calls[0]?.[1];
    expect(Array.isArray(args)).toBe(true);
    const argList = args as string[];
    const port = argList[argList.indexOf('--port') + 1];
    expect(proxyPort).toBeGreaterThan(0);
    expect(port).not.toBe(String(proxyPort));
    if (cluster) {
      const busPort = argList[argList.indexOf('--cluster-port') + 1];
      const announcePort = argList[argList.indexOf('--cluster-announce-port') + 1];
      expect(announcePort).toBe(String(proxyPort));
      expect(new Set([port, busPort, announcePort]).size).toBe(3);
    }
    await expectCleanup();
  }, 3000);

  it('closes the proxy if allocating the Redis directory fails', async () => {
    const error = new Error('fixture directory unavailable');
    directories.mockRejectedValueOnce(error);
    await expect(startRedis(cluster)).rejects.toBe(error);
    expectServersClosed(1);
    expect(directories).toHaveBeenCalledTimes(1);
    expect(spawned).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
  });
});
