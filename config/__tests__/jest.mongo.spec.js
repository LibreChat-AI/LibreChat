const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { once } = require('events');
const { MongoClient } = require('mongodb');
const { spawnSync } = require('child_process');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');

/** Runs a spec in the shared environment, where a test may take half a second. */
const run = (body) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jest-mongo-'));
  const config = {
    rootDir,
    testTimeout: 500,
    testEnvironment: path.resolve(__dirname, '..', 'jest.environment.cjs'),
  };
  fs.writeFileSync(path.join(rootDir, 'package.json'), '{}');
  fs.writeFileSync(
    path.join(rootDir, 'child.spec.js'),
    `const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));\n${body}`,
  );
  try {
    const jest = path.join(path.dirname(require.resolve('jest/package.json')), 'bin', 'jest.js');
    const { status, stderr } = spawnSync(
      process.execPath,
      [jest, '--config', JSON.stringify(config)],
      { cwd: rootDir, encoding: 'utf8' },
    );
    return { status, stderr };
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
};

describe('jest.environment', () => {
  test('a beforeAll may take longer than a test', () => {
    const { status, stderr } = run("beforeAll(() => pause(1000)); test('one', () => {});");
    expect(stderr).toContain('1 passed');
    expect(status).toBe(0);
  });

  test('a beforeAll keeps a limit of its own', () => {
    const { stderr } = run("beforeAll(() => pause(1000), 200); test('one', () => {});");
    expect(stderr).toContain('Exceeded timeout of 200 ms for a hook');
  });

  test('tests and other hooks keep the limit of a test', () => {
    const { stderr } = run("beforeEach(() => pause(1000)); test('one', () => {});");
    expect(stderr).toContain('Exceeded timeout of 500 ms for a hook');
    expect(run("test('one', () => pause(1000));").stderr).toContain(
      'Exceeded timeout of 500 ms for a test',
    );
  });

  test('a longer limit for the whole file counts for its beforeAll', async () => {
    const Environment = require('../jest.environment.cjs');
    const limit = (testTimeout, hook) => {
      Environment.prototype.handleTestEvent({ name: 'hook_start', hook }, { testTimeout });
      return hook.timeout;
    };
    expect(limit(15_000, { type: 'beforeAll' })).toBe(60_000);
    expect(limit(180_000, { type: 'beforeAll' })).toBe(180_000);
    expect(limit(15_000, { type: 'beforeEach' })).toBeUndefined();
  });
});

describe('jest.setup.mongo', () => {
  let holder;
  let port;

  beforeAll(async () => {
    holder = net.createServer((socket) => socket.destroy()).listen(0, '127.0.0.1');
    await once(holder, 'listening');
    port = holder.address().port;
  });

  afterAll(() => new Promise((resolve) => holder.close(resolve)));

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  /** Has the servers choose the held port, as if it had been free at that moment. */
  const choose = (times) => {
    const spy = jest.spyOn(MongoMemoryServer.prototype, 'getNewPort');
    for (let i = 0; i < times; i++) {
      spy.mockResolvedValueOnce(port);
    }
    return spy;
  };

  test('a server whose port was taken starts on another one', async () => {
    const ports = choose(2);
    const server = await MongoMemoryServer.create();
    expect(ports).toHaveBeenCalledTimes(3);
    expect(server.instanceInfo.port).not.toBe(port);
    expect(server.instanceInfo.instance.instanceOpts.launchTimeout).toBe(60_000);
    await server.stop();
  });

  test('a replica set whose port was taken starts on another one', async () => {
    const ports = choose(1);
    const set = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    expect(ports).toHaveBeenCalledTimes(2);
    expect(set.getUri()).not.toContain(`:${port}`);
    await set.stop();
  });

  /** On Windows a second MongoDB can start on a port in use, so there it never counts as taken. */
  const posixDescribe = process.platform === 'win32' ? describe.skip : describe;
  posixDescribe('where MongoDB has the port', () => {
    test('a replica set whose port was taken leaves the server on that port running', async () => {
      const server = await MongoMemoryServer.create();
      jest
        .spyOn(MongoMemoryServer.prototype, 'getNewPort')
        .mockResolvedValueOnce(server.instanceInfo.port);
      const set = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
      const client = new MongoClient(server.getUri(), { serverSelectionTimeoutMS: 2000 });
      try {
        await expect(client.db('admin').command({ ping: 1 })).resolves.toEqual({ ok: 1 });
      } finally {
        await client.close();
        await Promise.all([server.stop(), set.stop()]);
      }
    });
  });

  test('gives up after the third port', async () => {
    const ports = choose(4);
    await expect(MongoMemoryServer.create()).rejects.toThrow(/already in use|code "48"/);
    expect(ports).toHaveBeenCalledTimes(3);
  });

  test('a port that has to stay is not replaced', async () => {
    const launches = jest.spyOn(MongoMemoryServer.prototype, '_startUpInstance');
    const instance = { port, portGeneration: false };
    await expect(MongoMemoryServer.create({ instance })).rejects.toThrow(
      /already in use|code "48"/,
    );
    expect(launches).toHaveBeenCalledTimes(1);
  });

  test('a server keeps a start limit of its own', async () => {
    const server = await MongoMemoryServer.create({ instance: { launchTimeout: 20_000 } });
    expect(server.instanceInfo.instance.instanceOpts.launchTimeout).toBe(20_000);
    await server.stop();
  });

  test('another failure is not tried again', async () => {
    const launches = jest.spyOn(MongoMemoryServer.prototype, '_startUpInstance');
    const server = new MongoMemoryServer({ instance: { args: ['--noSuchOption'] } });
    await expect(server.start()).rejects.toThrow('Instance closed unexpectedly with code "2"');
    expect(launches).toHaveBeenCalledTimes(1);
  });
});
