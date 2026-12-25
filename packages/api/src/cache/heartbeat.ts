import { logger } from '@librechat/data-schemas';

/** The slice of an ioredis `Redis` or `Cluster` client the heartbeat needs. */
export interface HeartbeatClient {
  readonly status: string;
  readonly options?: object;
  ping(): Promise<unknown>;
  /** On a cluster, the only public command besides SUBSCRIBE that reaches its subscription socket. */
  unsubscribe?(channel: string): Promise<unknown>;
  on(event: 'end' | 'connecting', listener: () => void): unknown;
  off(event: 'end' | 'connecting', listener: () => void): unknown;
  disconnect(reconnect?: boolean): void;
  /** Present on a standalone client and on every cluster node; a cluster itself owns no socket. */
  stream?: { readonly destroyed: boolean; destroy(error?: Error): unknown };
  /** A cluster exposes its node connections, each with a socket of its own to probe. */
  nodes?(role: 'all'): HeartbeatClient[];
}

export interface RedisHeartbeatOptions {
  client: HeartbeatClient;
  /** Milliseconds between probes; a non-positive value disables the heartbeat. */
  intervalMs: number;
  /** Milliseconds a probe may go unanswered before the socket is presumed dead. */
  timeoutMs: number;
  /** Client label used in log lines. */
  label: string;
  /** The client is a dedicated pub/sub subscriber, so a cluster's subscription socket is probed too. */
  subscriber?: boolean;
  /** The client's own TCP connect limit in milliseconds; unset or 0 counts as the ioredis default. */
  connectTimeoutMs?: number;
}

/** Never subscribed to: UNSUBSCRIBE of an unknown channel changes nothing and still gets a reply. */
const PROBE_CHANNEL = 'librechat:heartbeat';
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

type ProbeOutcome = 'pong' | 'rejected' | 'expired';

function describeTarget(target: HeartbeatClient, label: string): string {
  const options = target.options;
  if (options != null && 'host' in options && 'port' in options) {
    return `${label} ${String(options.host)}:${String(options.port)}`;
  }
  return label;
}

/**
 * A cluster's sockets belong to its nodes, and a cluster-level PING is routed to one of
 * them, so a healthy reply there says nothing about the others. A standalone client is
 * its own single target.
 */
function probeTargets(client: HeartbeatClient): HeartbeatClient[] {
  return client.nodes != null ? client.nodes('all') : [client];
}

/**
 * Drops the current socket without waiting for the peer. `disconnect(true)` calls
 * `stream.end()`, whose FIN a vanished peer never acknowledges, so ioredis would not
 * observe `close` until the kernel retransmission timeout — the very wait a heartbeat
 * exists to avoid. Destroying the stream raises `close` immediately, after which ioredis
 * reconnects through its retry strategy, replays the commands it was holding, and
 * re-subscribes a subscriber's channels. A cluster node whose socket closes is dropped
 * from the pool and recreated on the next slot refresh, with its commands retried through
 * the cluster's redirection path. Anything without a socket falls back to the regular
 * reconnect.
 */
export function forceRedisReconnect(client: HeartbeatClient, reason: string): void {
  const stream = client.stream;
  if (stream != null && !stream.destroyed) {
    stream.destroy(new Error(reason));
    return;
  }
  client.disconnect(true);
}

/**
 * Drops every node connection of a cluster. An emptied pool is what makes ioredis close
 * and restart a cluster: it reads the slots again, picks a new subscription connection,
 * re-subscribes the channels and emits `ready`. `disconnect(true)` would leave sockets
 * that never acknowledge a FIN lingering, and their late `end` evicts the new nodes.
 */
function forceClusterReconnect(client: HeartbeatClient, reason: string): void {
  for (const node of client.nodes?.('all') ?? []) {
    forceRedisReconnect(node, reason);
  }
}

/**
 * Probes each connection with deadline-bounded PINGs and tears a socket down when its
 * probe goes unanswered. A peer that disappears without a FIN or RST (a dropped NAT
 * entry, a proxy failover, a migrated VM) leaves the socket "connected" from ioredis's
 * point of view: no error fires, every command waits, and only the kernel's
 * retransmission or keepalive timeout — about fifteen minutes at Linux defaults — ends
 * the wait. Dedicated subscriber connections are the worst case, since nothing else
 * ever writes to them. A cluster is probed node by node for the same reason.
 *
 * A cluster sends SUBSCRIBE through one more socket that `nodes()` does not list, so every
 * node can answer while each subscription hangs. For a `subscriber`, an UNSUBSCRIBE of an
 * unused channel makes the round trip on that socket through the public API; unlike a
 * published message it needs no channel permission and reaches no other server. It assumes
 * no sharded (SSUBSCRIBE) channels, which ioredis would forget on the reply. A cluster can
 * also wait forever for a peer that accepts the connection and then goes quiet before the
 * cluster is ready, so an attempt that outlives the connect and probe limits is restarted.
 *
 * Only a probe that neither resolves nor rejects within `timeoutMs` counts: a rejected
 * probe means ioredis already knows the connection state and is handling it. A target is
 * skipped while it is not ready or its previous probe is still waiting, and the heartbeat
 * ends with the client (`end` fires only once ioredis stops reconnecting).
 */
export function startRedisHeartbeat(options: RedisHeartbeatOptions): () => void {
  const { client, intervalMs, timeoutMs, label, subscriber, connectTimeoutMs } = options;
  if (intervalMs <= 0) {
    return () => undefined;
  }
  if (timeoutMs <= 0) {
    logger.warn(
      `${label} heartbeat disabled: the probe deadline must be positive, got ${timeoutMs}ms`,
    );
    return () => undefined;
  }

  const inFlight = new Set<HeartbeatClient>();
  const attemptLimitMs = (connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS) + timeoutMs;
  let stopped = false;
  let attemptedAt = performance.now();
  const onConnecting = (): void => {
    attemptedAt = performance.now();
  };

  const probe = async (
    target: HeartbeatClient,
    send: () => Promise<unknown>,
    onExpired: () => void,
  ): Promise<void> => {
    if (stopped || inFlight.has(target) || target.status !== 'ready') {
      return;
    }
    inFlight.add(target);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<ProbeOutcome>((resolve) => {
      deadline = setTimeout(() => resolve('expired'), timeoutMs);
      deadline.unref?.();
    });
    const answered = send().then(
      (): ProbeOutcome => 'pong',
      (): ProbeOutcome => 'rejected',
    );
    try {
      const outcome = await Promise.race([answered, expired]);
      if (outcome !== 'expired' || stopped) {
        return;
      }
      onExpired();
    } finally {
      clearTimeout(deadline);
      inFlight.delete(target);
    }
  };

  const probeNode = (target: HeartbeatClient): Promise<void> =>
    probe(
      target,
      () => target.ping(),
      () => {
        const name = describeTarget(target, label);
        logger.warn(`${name} heartbeat: no PING reply within ${timeoutMs}ms, reconnecting`);
        forceRedisReconnect(target, `${name} heartbeat timed out after ${timeoutMs}ms`);
      },
    );

  const checkCluster = (): void => {
    const attempt = attemptedAt;
    if (client.status === 'ready' && subscriber && client.unsubscribe != null) {
      const send = client.unsubscribe.bind(client, PROBE_CHANNEL);
      void probe(client, send, () => {
        /** The cluster restarted while the probe waited, so its silence is about an old socket. */
        if (attempt !== attemptedAt) {
          return;
        }
        const reason = `no reply on the subscription connection within ${timeoutMs}ms`;
        logger.warn(`${label} heartbeat: ${reason}, reconnecting`);
        forceClusterReconnect(client, `${label} heartbeat: ${reason}`);
      });
      return;
    }
    const elapsed = performance.now() - attempt;
    if (
      (client.status === 'connecting' || client.status === 'connect') &&
      elapsed > attemptLimitMs
    ) {
      const reason = `cluster not ready after ${Math.round(elapsed)}ms`;
      logger.warn(`${label} heartbeat: ${reason}, reconnecting`);
      forceClusterReconnect(client, `${label} heartbeat: ${reason}`);
    }
  };

  const timer = setInterval(() => {
    for (const target of probeTargets(client)) {
      void probeNode(target);
    }
    if (client.nodes != null) {
      checkCluster();
    }
  }, intervalMs);
  timer.unref?.();

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(timer);
    client.off('end', stop);
    client.off('connecting', onConnecting);
  };
  client.on('end', stop);
  client.on('connecting', onConnecting);
  return stop;
}
