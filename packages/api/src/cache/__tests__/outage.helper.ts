import net from 'node:net';
import Redis from 'ioredis';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for Redis state');
    }
    await sleep(20);
  }
}

const MAX_BIND_ATTEMPTS = 5;
const BIND_CONFLICT =
  /bind:\s*(?:Address already in use|Only one usage of each socket address)|EADDRINUSE/i;

/** Reserves distinct localhost TCP ports while held open, then releases them right before spawn. */
async function reservePorts(count: number): Promise<number[]> {
  const servers: net.Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = net.createServer();
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP address');
      }
      ports.push(address.port);
    }
    return ports;
  } finally {
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  }
}

/** Real Redis behind a TCP fault boundary, including the port advertised to Cluster clients. */
export async function startRedis(cluster: boolean, { readyTimeoutMs = 5000 } = {}) {
  let upstreamPort = 0;
  const sockets = new Set<Socket>();
  const subscriberSockets = new Set<Socket>();
  const mutedSockets = new WeakSet<Socket>();
  let blocked = false;
  let dropReplies = false;
  let interruptSubscription = false;
  let interruptedSubscriptions = 0;
  const proxy = net.createServer((socket) => {
    if (blocked || upstreamPort === 0) {
      socket.destroy();
      return;
    }
    const upstream = net.connect(upstreamPort, '127.0.0.1');
    for (const connection of [socket, upstream]) {
      sockets.add(connection);
      connection.on('error', () => connection.destroy());
      connection.on('close', () => {
        sockets.delete(connection);
        subscriberSockets.delete(socket);
        socket.destroy();
        upstream.destroy();
      });
    }
    socket.pipe(upstream);
    let replyTail = '';
    const subscribeReply = '$9\r\nsubscribe\r\n';
    upstream.on('data', (chunk: Buffer) => {
      const reply = replyTail + chunk.toString('latin1');
      replyTail = reply.slice(-subscribeReply.length);
      if (reply.includes(subscribeReply)) {
        subscriberSockets.add(socket);
      }
      if (interruptSubscription && reply.includes(subscribeReply)) {
        interruptSubscription = false;
        interruptedSubscriptions++;
        socket.destroy();
        upstream.destroy();
        return;
      }
      if (!dropReplies && !mutedSockets.has(socket)) {
        socket.write(chunk);
      }
    });
  });
  let dir: string | undefined;
  let child: ChildProcess | undefined;
  let childClosed: Promise<void> | undefined;
  let admin: Redis | undefined;
  let startupError: Error | undefined;
  const close = async (): Promise<void> => {
    admin?.disconnect();
    for (const socket of sockets) {
      socket.destroy();
    }
    const proxyClosed = new Promise<void>((resolve) => proxy.close(() => resolve()));
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await Promise.all([proxyClosed, childClosed]);
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  };

  try {
    // Bind the proxy first and keep it open so reserved Redis ports can never collide with it.
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP proxy address');
    }
    dir = await mkdtemp(join(tmpdir(), 'redis-outage-'));
    const binary = process.env.REDIS_SERVER_BIN ?? 'redis-server';
    for (let attempt = 1; attempt <= MAX_BIND_ATTEMPTS; attempt++) {
      const [port, busPort] = await reservePorts(cluster ? 2 : 1);
      upstreamPort = port;
      let output = '';
      let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      let started = false;
      const collectOutput = (chunk: Buffer): void => {
        output = (output + chunk.toString()).slice(-4096);
      };
      const activeChild = spawn(
        binary,
        [
          '--bind',
          '127.0.0.1',
          '--port',
          String(port),
          '--dir',
          dir,
          '--save',
          '',
          '--appendonly',
          'no',
          '--unixsocket',
          '',
          ...(cluster
            ? [
                '--cluster-enabled',
                'yes',
                '--cluster-config-file',
                'nodes.conf',
                '--cluster-port',
                String(busPort),
                '--cluster-announce-ip',
                '127.0.0.1',
                '--cluster-announce-port',
                String(address.port),
                '--cluster-announce-bus-port',
                String(busPort),
              ]
            : []),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      child = activeChild;
      activeChild.stdout?.on('data', collectOutput);
      activeChild.stderr?.on('data', collectOutput);
      activeChild.on('error', (error: Error) => {
        startupError = new Error(`Unable to start Redis (${binary}): ${error.message}`, {
          cause: error,
        });
      });
      childClosed = new Promise<void>((resolve) => {
        activeChild.once('error', () => {
          if (!activeChild.pid) {
            resolve();
          }
        });
        activeChild.once('close', (code, signal) => {
          if (!started) {
            exited = { code, signal };
            startupError ??= new Error(
              `Redis exited before becoming ready (code=${code}, signal=${signal}): ${output.trim()}`,
            );
          }
          resolve();
        });
      });
      admin = new Redis(port, '127.0.0.1', {
        retryStrategy: () => 20,
        enableReadyCheck: true,
        maxRetriesPerRequest: 3,
        keyPrefix: '',
      });
      admin.on('error', () => undefined);
      try {
        await waitUntil(() => {
          if (startupError) {
            throw startupError;
          }
          return admin?.status === 'ready';
        }, readyTimeoutMs);
        if (startupError) {
          throw startupError;
        }
        if (cluster) {
          await admin.cluster('ADDSLOTSRANGE', '0', '16383');
          const deadline = Date.now() + 5000;
          while (!((await admin.cluster('INFO')) as string).includes('cluster_state:ok')) {
            if (startupError) {
              throw startupError;
            }
            if (Date.now() > deadline) {
              throw new Error('Redis cluster did not become ready');
            }
            await sleep(50);
          }
        }
        started = true;
        activeChild.stdout?.off('data', collectOutput);
        activeChild.stderr?.off('data', collectOutput);
        activeChild.stdout?.resume();
        activeChild.stderr?.resume();
        break;
      } catch (error) {
        const canRetryBind =
          attempt < MAX_BIND_ATTEMPTS &&
          exited != null &&
          exited.code !== 0 &&
          exited.signal === null &&
          BIND_CONFLICT.test(output);
        if (!canRetryBind) {
          throw error;
        }
        admin.disconnect();
        admin = undefined;
        await childClosed;
        child = undefined;
        childClosed = undefined;
        startupError = undefined;
        if (cluster) {
          await rm(join(dir, 'nodes.conf'), { force: true });
        }
      }
    }
    if (!admin) {
      throw new Error('Redis admin client was not initialized');
    }
    return {
      url: `redis://127.0.0.1:${address.port}`,
      admin,
      dropReplies: () => {
        dropReplies = true;
      },
      /** Silences the sockets that carry subscriptions without closing them; new ones answer. */
      muteSubscribers: () => {
        for (const socket of subscriberSockets) {
          mutedSockets.add(socket);
        }
        return subscriberSockets.size;
      },
      interruptNextSubscription: () => {
        interruptSubscription = true;
      },
      get interruptedSubscriptions() {
        return interruptedSubscriptions;
      },
      block: () => {
        blocked = true;
        for (const socket of sockets) {
          socket.destroy();
        }
      },
      restore: () => {
        blocked = false;
        dropReplies = false;
      },
      close,
    };
  } catch (error) {
    const failure = startupError ?? error;
    await close();
    throw failure;
  }
}
