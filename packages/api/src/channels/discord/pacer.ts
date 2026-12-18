import { createHash, randomUUID } from 'node:crypto';
import { getTenantId } from '@librechat/data-schemas';
import { setTimeout as sleep } from 'node:timers/promises';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type {
  createDiscordApplicationStorage,
  createDiscordHealthWriter,
} from '@librechat/data-schemas';
import type { DiscordPaceStore, DiscordPaceState } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RedisScriptClient } from '~/cache/redisScript';
import type { DiscordKeyring } from './keys';
import { discordRateBody, suppressDiscordRequest } from './webhook';
import { createConcurrencyLimiter } from '~/utils/promise';
import { evalScript } from '~/cache/redisScript';
import { detachOnAbort } from '~/utils/promises';
import { discordCredentialScope } from './keys';
import { withKeyLock } from '~/utils/keylock';

type Policy = DiscordChannelConfig['pacer'];
const retention = 24 * 60 * 60_000;
/** An interaction token lives 15 minutes; its pacing state is useless after that. */
const webhookRetention = 16 * 60_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const increment = `
local raw = redis.call('GET', KEYS[1])
local state = raw and cjson.decode(raw) or {}
state[ARGV[1]] = (state[ARGV[1]] or 0) + 1
state.version = ARGV[2]
return redis.call('SET', KEYS[1], cjson.encode(state), 'PX', ARGV[3])
`;
function route(url: string, init: RequestInit) {
  const path = new URL(url);
  const method = (init.method ?? 'GET').toUpperCase();
  if (path.origin !== 'https://discord.com' || !path.pathname.startsWith('/api/v10/')) {
    throw new Error('Invalid Discord API endpoint');
  }
  const parts = path.pathname.slice('/api/v10/'.length).split('/');
  const auth = new Headers(init.headers).get('authorization');
  const bot = auth?.startsWith('Bot ') === true;
  const webhook = parts[0] === 'webhooks';
  const client = init.body instanceof URLSearchParams ? init.body.get('client_id') : undefined;
  const identity = auth ?? (webhook ? 'webhook:' + parts[2] : 'oauth:' + (client ?? 'public'));
  const credential = digest(identity);
  let major = '';
  if (webhook) major = digest(parts[1] + '/' + parts[2]);
  else if (['guilds', 'channels'].includes(parts[0])) major = parts[0] + '/' + parts[1];
  if (webhook) parts[2] = ':token';
  const template = parts.map((value) => (/^\d+$/.test(value) ? ':id' : value)).join('/');
  let kind = 'oauth';
  if (bot) kind = 'bot';
  else if (webhook) kind = 'webhook';
  return {
    kind,
    credential,
    method,
    bot,
    auth,
    major,
    global: auth ? credential : 'unauthenticated',
    alias: 'route/' + digest(JSON.stringify([kind, method, template])),
  };
}

function cooldown(until: number, now: number, scope: 'user' | 'shared' | 'global') {
  const seconds = (until - now) / 1000;
  return suppressDiscordRequest(
    Response.json(
      { retry_after: seconds, global: scope === 'global' },
      { status: 429, headers: { 'Retry-After': String(seconds), 'X-RateLimit-Scope': scope } },
    ),
  );
}

async function change(
  store: Pick<DiscordPaceStore, 'read' | 'write'>,
  key: string,
  now: number,
  alter: (row: DiscordPaceState) => DiscordPaceState | null,
  ttl = retention,
  initial?: DiscordPaceState | null,
) {
  let row = initial === undefined ? await store.read(key) : initial;
  for (;;) {
    const next = alter(row ?? { version: '' });
    if (!next) return null;
    const saved = { ...next, version: randomUUID() };
    if (await store.write(key, row?.version, saved, ttl, now)) return saved;
    row = await store.read(key);
  }
}

function owns(row: DiscordPaceState, permit: string): boolean {
  return (
    row.permit === permit ||
    Boolean(
      row.readers?.some((reader) => reader.permit === row.permit) &&
        row.readers.some((reader) => reader.permit === permit),
    )
  );
}

function healthTime(row: DiscordPaceState): number | undefined {
  // A legacy writer preserves unknown fields but changes pausedUntil when it reopens the breaker.
  return row.healthPausedUntil === row.pausedUntil
    ? (row.healthObservedAt ?? row.observedAt)
    : row.observedAt;
}

function released(row: DiscordPaceState, permit: string): DiscordPaceState {
  const readers = row.readers?.filter((reader) => reader.permit !== permit);
  return {
    ...row,
    readers: readers?.length ? readers : undefined,
    permit: readers?.[0]?.permit,
    leasedUntil: readers?.length
      ? Math.max(...readers.map((reader) => reader.until))
      : (row.writer?.until ?? 0),
  };
}

/** Reconcile a breaker result only against the credential currently stored for the application. */
export function createDiscordCredentialHealth(deps: {
  applications: Pick<ReturnType<typeof createDiscordApplicationStorage>, 'credentials'>;
  write: ReturnType<typeof createDiscordHealthWriter>;
  keys: Pick<DiscordKeyring, 'open'>;
}) {
  return async (
    id: string,
    token: string,
    invalid: boolean,
    observedAt: number,
  ): Promise<boolean> => {
    const row = await deps.applications.credentials(id);
    if (!row) return false;
    const aad = discordCredentialScope(getTenantId(), id, row.generation);
    const stored = await deps.keys.open('cred', row.encryptedBotToken, aad);
    return (
      stored === token && deps.write(id, row.revision, row.encryptedBotToken, invalid, observedAt)
    );
  };
}

export function createDiscordPacer(deps: {
  mongo: DiscordPaceStore;
  redis: RedisScriptClient | null;
  policy: () => Promise<{ pacer: Policy }>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  health: (
    applicationId: string,
    token: string,
    invalid: boolean,
    observedAt: number,
  ) => Promise<boolean | void>;
  warn?: (event: string) => void;
}) {
  const rates = deps.mongo;
  const redis = deps.redis;
  const metrics: DiscordPaceStore['increment'] = redis
    ? async (id, field, _now, ttl) => {
        await evalScript(redis, increment, 1, 'discord:pacer:' + id, field, randomUUID(), ttl);
      }
    : (id, field, now, ttl) => deps.mongo.increment(id, field, now, ttl);
  const instance = randomUUID();
  const queues = new Map<
    string,
    { limit: ReturnType<typeof createConcurrencyLimiter>; count: number }
  >();
  const observers = new Map<
    string,
    { done: Promise<void>; stop: AbortController; waiters: number }
  >();
  async function waitForReader(lease: string, permit: string, ttl: number, signal: AbortSignal) {
    signal.throwIfAborted();
    let observer = observers.get(permit);
    if (!observer) {
      const stop = new AbortController();
      const budget = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.ceil(ttl))]);
      const poll = async () => {
        for (let delay = 15; !budget.aborted; delay = Math.min(125, delay * 2)) {
          await sleep(delay, undefined, { signal: budget });
          const row = await detachOnAbort(rates.read(lease), budget);
          if (!row || !owns(row, permit)) return;
        }
      };
      const done = poll().catch((error: unknown) => {
        if (!budget.aborted) throw error;
      });
      observer = { done, stop, waiters: 0 };
      observers.set(permit, observer);
    }
    observer.waiters++;
    try {
      await detachOnAbort(observer.done, signal);
    } finally {
      if (--observer.waiters === 0) {
        observers.delete(permit);
        observer.stop.abort();
      }
    }
  }
  function queueRead<T>(key: string, capacity: number, signal: AbortSignal, run: () => Promise<T>) {
    const queue = queues.get(key) ?? { limit: createConcurrencyLimiter(capacity), count: 0 };
    queue.limit.setConcurrency(capacity);
    queue.count++;
    queues.set(key, queue);
    return queue.limit(run, signal).finally(() => {
      if (--queue.count === 0) queues.delete(key);
    });
  }
  const defaults = discordChannelConfigSchema.shape.pacer.parse({});
  let readConcurrency = defaults.readConcurrency;
  let policyTimeout = defaults.timeoutMs;
  let policyObservedAt = -1;
  return async (url: string, init: RequestInit = {}, applicationId?: string): Promise<Response> => {
    init.signal?.throwIfAborted();
    const scope = route(url, init);
    // Rows keyed by one interaction token expire with it; the global and route-wide rows are
    // shared with other routes and keep their own lifetime.
    const ttl = (key: string, value: number) =>
      key === 'global/' + scope.global || key.startsWith('shared-route/')
        ? value
        : Math.min(value, webhookRetention);
    const store: DiscordPaceStore =
      scope.kind === 'webhook'
        ? {
            ...deps.mongo,
            increment: (key, field, now, life) =>
              deps.mongo.increment(key, field, now, ttl(key, life)),
            observeBucket: (key, bucket, observedAt, life, now) =>
              deps.mongo.observeBucket(key, bucket, observedAt, ttl(key, life), now),
            write: (key, version, next, life, now) =>
              deps.mongo.write(key, version, next, ttl(key, life), now),
          }
        : deps.mongo;
    const read = scope.bot && ['GET', 'HEAD'].includes(scope.method);
    const resourceKey = read ? digest(scope.major) : undefined;
    const started = performance.now();
    const settingsTimeout = AbortSignal.timeout(policyTimeout);
    const settingsSignal = init.signal
      ? AbortSignal.any([init.signal, settingsTimeout])
      : settingsTimeout;
    // The deployment policy can change. Its last observed budget also bounds the next read.
    const settings = deps.policy().then(({ pacer }) => {
      if (started >= policyObservedAt) {
        policyObservedAt = started;
        policyTimeout = pacer.timeoutMs;
        readConcurrency = pacer.readConcurrency ?? 3;
      }
      return pacer;
    });
    const pacer = await detachOnAbort(settings, settingsSignal);
    const backoff = (openings: number) =>
      Math.min(pacer.maxProbeDelayMs, pacer.probeDelayMs * 2 ** Math.min(20, openings - 1));
    const deadline = started + pacer.timeoutMs;
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new DOMException('Discord request timed out', 'TimeoutError');
    const timeout = AbortSignal.timeout(remaining);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const target =
      scope.bot && applicationId
        ? digest(JSON.stringify([getTenantId() ?? null, applicationId]))
        : undefined;
    let received: ((value: Response) => void) | undefined;
    const acknowledged = new Promise<Response>((resolve) => {
      received = resolve;
    });
    let response: Response | undefined;
    let contention = 15;
    const run = async () => {
      const lease = 'credential/' + scope.credential;
      const global = 'global/' + scope.global;
      const mapping = scope.alias + '/' + scope.credential;
      const hint = 'shared-route/' + scope.alias;
      const bucket = (id: string) =>
        'bucket/' + digest(JSON.stringify([scope.credential, id, scope.major]));
      const shared = (id: string) => 'shared/' + digest(JSON.stringify([id, scope.major]));
      const permit = randomUUID();
      let before: DiscordPaceState | undefined;
      let claimed: DiscordPaceState;
      let observedAt = 0;
      let alias: string;
      let waiting = false;
      try {
        for (;;) {
          signal.throwIfAborted();
          const [now, [guard, known, all, common]] = await detachOnAbort(
            Promise.all([store.now(), store.readMany([lease, mapping, global, hint])]),
            signal,
          );
          if (guard?.openings && (guard.pausedUntil ?? 0) > now) {
            if (
              target &&
              applicationId &&
              scope.auth &&
              (guard.healthPending || guard.healthTarget !== target)
            ) {
              try {
                const recorded = await deps.health(
                  applicationId,
                  scope.auth.slice(4),
                  true,
                  healthTime(guard) ?? now,
                );
                if (recorded !== false)
                  await change(store, lease, now, (row) =>
                    row.openings && healthTime(row) === healthTime(guard)
                      ? {
                          ...row,
                          healthTarget: target,
                          healthKnown: true,
                          healthPending: undefined,
                          healthObservedAt: undefined,
                          healthPausedUntil: undefined,
                        }
                      : null,
                  );
              } catch {
                deps.warn?.('discord_pacer_accounting_unavailable');
              }
            }
            return suppressDiscordRequest(new Response(null, { status: 401 }));
          }
          if (all?.pausedUntil && all.pausedUntil > now)
            return cooldown(all.pausedUntil, now, 'global');
          alias = known?.bucket ?? scope.alias;
          const window = guard?.readers?.some((reader) => reader.permit === guard.permit);
          const readers = window ? (guard?.readers?.filter((r) => r.until > now) ?? []) : [];
          const routeKey = bucket(scope.alias);
          const bucketKey = bucket(alias);
          const suggested =
            common?.bucket && common.bucket !== alias ? bucket(common.bucket) : undefined;
          const discovering = !known?.bucket;
          const parallel = read && !guard?.openings;
          // Each outstanding read can still return a 401 under the policy of its admitting worker.
          const threshold = Math.min(
            pacer.invalidThreshold,
            ...readers.map((reader) => reader.threshold ?? pacer.invalidThreshold),
          );
          const allowance = Math.min(
            readConcurrency,
            ...readers.map((reader) =>
              reader.instance === instance ? readConcurrency : (reader.concurrency ?? 3),
            ),
            threshold - (guard?.failures ?? 0),
          );
          const blocker = readers.find(
            (r) =>
              // Until Discord identifies the bucket, only the major resource can separate routes safely.
              ((!r.resource || r.resource === resourceKey) &&
                (discovering || r.route === r.bucket)) ||
              r.route === routeKey ||
              r.bucket === bucketKey ||
              r.hint === bucketKey ||
              (suggested && (r.bucket === suggested || r.hint === suggested)),
          );
          const busy = !parallel || readers.length >= allowance || blocker;
          // Keep the legacy exclusive lease visible to older processes throughout a read window.
          let leasedUntil = guard?.leasedUntil ?? 0;
          if (window)
            leasedUntil = busy && readers.length ? Math.min(...readers.map((r) => r.until)) : 0;
          const writer = guard?.writer && guard.writer.until > now ? guard.writer : undefined;
          if (writer && writer.permit !== permit) leasedUntil = Math.max(leasedUntil, writer.until);
          else if (writer?.permit === permit && !guard?.permit) leasedUntil = 0;
          if (!parallel && guard && readers.length && !writer) {
            // Reserve the next exclusive turn. Existing readers finish and later readers wait.
            const until = now + Math.max(1, deadline - performance.now());
            waiting = await store.write(
              lease,
              guard.version,
              { ...guard, version: randomUUID(), writer: { permit, until } },
              retention,
              now,
            );
            continue;
          }
          if (leasedUntil > now) {
            const delay = Math.min(contention, leasedUntil - now);
            contention = Math.min(125, contention * 2);
            // Bucket contention leaves capacity for unrelated routes waiting in this process.
            if (parallel && blocker && !writer && readers.length < allowance) {
              return () => waitForReader(lease, blocker.permit, blocker.until - now, signal);
            }
            await sleep(delay, undefined, { signal });
            continue;
          }
          const keys = [bucketKey, shared(alias)];
          if (alias !== scope.alias) keys.push(bucket(scope.alias), shared(scope.alias));
          // A second credential can encounter the resource before it learns a private bucket.
          const hinted =
            common?.bucket && common.bucket !== alias ? shared(common.bucket) : undefined;
          if (hinted) keys.push(hinted);
          const floors = await detachOnAbort(store.readMany(keys), signal);
          const [local, resource] = floors;
          const previous = alias !== scope.alias ? floors[2] : undefined;
          const previousShared = alias !== scope.alias ? floors[3] : undefined;
          const commonUntil = hinted ? (floors[floors.length - 1]?.pausedUntil ?? 0) : 0;
          const until = Math.max(
            local?.pausedUntil ?? 0,
            resource?.pausedUntil ?? 0,
            previous?.pausedUntil ?? 0,
            previousShared?.pausedUntil ?? 0,
            commonUntil,
          );
          if (until > now) {
            const acrossCredentials =
              until === resource?.pausedUntil ||
              until === previousShared?.pausedUntil ||
              until === commonUntil;
            return cooldown(until, now, acrossCredentials ? 'shared' : 'user');
          }
          observedAt = Math.max(now, (guard?.observedAt ?? 0) + 1);
          const untilLease = now + pacer.timeoutMs + 5000;
          const active = parallel
            ? [
                ...readers,
                {
                  permit,
                  until: untilLease,
                  threshold: pacer.invalidThreshold,
                  instance,
                  concurrency: readConcurrency,
                  bucket: bucketKey,
                  route: routeKey,
                  hint: suggested,
                  resource: resourceKey,
                },
              ]
            : undefined;
          const next = {
            ...guard,
            observedAt,
            version: randomUUID(),
            readers: active,
            writer: undefined,
            permit: active?.[0].permit ?? permit,
            leasedUntil: active ? Math.max(...active.map((r) => r.until)) : untilLease,
          };
          signal.throwIfAborted();
          if (await store.write(lease, guard?.version, next, retention, now)) {
            before = guard;
            claimed = next;
            waiting = false;
            break;
          }
        }
      } finally {
        if (waiting)
          await change(store, lease, await store.now(), (row) =>
            row.writer?.permit === permit
              ? { ...row, writer: undefined, leasedUntil: row.permit ? row.leasedUntil : 0 }
              : null,
          );
      }

      let attempted = false;
      let completed = false;
      try {
        signal.throwIfAborted();
        const connecting = new AbortController();
        const expire = () => connecting.abort(timeout.reason);
        timeout.addEventListener('abort', expire, { once: true });
        try {
          attempted = true;
          response = await deps.fetch(url, {
            ...init,
            signal: init.signal
              ? AbortSignal.any([init.signal, connecting.signal])
              : connecting.signal,
          });
        } finally {
          // After headers, the REST caller owns its bounded body read.
          timeout.removeEventListener('abort', expire);
        }
        // Reserve the bounded accounting read before cancellation can expose the original body.
        const readDetails =
          response.status === 429 ||
          (scope.bot &&
            response.status === 403 &&
            response.headers.get('content-type')?.toLowerCase().startsWith('application/json'));
        const body = readDetails ? discordRateBody(response.clone(), signal) : undefined;
        // A provider can consume a successful mutation before its caller's deadline.
        // Return its headers while the credential lease still protects the accounting work.
        if (
          response.ok &&
          init.signal &&
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(scope.method)
        ) {
          received?.(response);
        }
        const now = await store.now();
        const status = response.status;
        const details = (await body) ?? {};
        let health: { token: string; invalid: boolean; at: number } | undefined;
        let reconcileRelease: (() => Promise<void>) | undefined;
        if (scope.bot) {
          const auth = scope.auth;
          // Discord's missing-access and missing-permissions codes establish authenticated access.
          const authenticated =
            response.ok || (status === 403 && (details.code === 50001 || details.code === 50013));
          // A majority read can linearize a healthy no-op without another journaled lease write.
          // Inspect the current state so a concurrent 401 completed before this response is cleared.
          const inspect =
            status !== 401 &&
            !claimed.healthPending &&
            !claimed.failures &&
            !claimed.openings &&
            (!target || !authenticated || (claimed.healthKnown && target === claimed.healthTarget));
          const account = async (initial?: DiscordPaceState) => {
            const accepted = await change(
              store,
              lease,
              now,
              (row) => {
                health = undefined;
                if (!owns(row, permit)) return null;
                // A read already in flight when a different worker trips the breaker is not a probe.
                if (read && row.openings && !before?.openings) return null;
                const failures = status === 401 ? (row.failures ?? 0) + 1 : 0;
                const opens =
                  failures >= pacer.invalidThreshold || Boolean(row.openings && !authenticated);
                const openings = opens ? (row.openings ?? 0) + 1 : 0;
                const report =
                  applicationId &&
                  auth &&
                  (opens ||
                    (row.openings && authenticated) ||
                    ((row.healthPending || !row.healthKnown || row.healthTarget !== target) &&
                      authenticated));
                if (inspect && !report && !row.failures && !row.openings) return null;
                const at = Math.max(now, (row.observedAt ?? 0) + 1);
                if (report && auth) health = { token: auth.slice(4), invalid: opens, at };
                const pausedUntil = now + (opens ? backoff(openings) : 0);
                return {
                  ...row,
                  failures,
                  openings,
                  observedAt: at,
                  pausedUntil,
                  ...((report || (!applicationId && (opens || row.openings))) && {
                    healthPending: true,
                    healthObservedAt: at,
                    healthPausedUntil: pausedUntil,
                  }),
                };
              },
              retention,
              initial,
            );
            if (accepted) claimed = accepted;
          };
          // An uncontended healthy reader can settle with its original version after publishing rate limits.
          if (inspect && read && claimed.readers?.length === 1) reconcileRelease = () => account();
          else await account(inspect && read ? undefined : claimed);
        }
        const headers = response.headers;
        const learned = headers.get('x-ratelimit-bucket');
        if (learned) alias = learned;
        const limited = response.status === 429;
        const raw = headers.get('x-ratelimit-scope');
        const whole =
          limited &&
          (raw === 'global' || details.global || headers.get('x-ratelimit-global') === 'true');
        const seconds = (value: string | null) => {
          const n = Number(value);
          return Number.isFinite(n) && n > 0 ? Math.ceil(n * 1000) : 0;
        };
        const remoteTime = Date.parse(headers.get('date') ?? '');
        const absolute = seconds(headers.get('x-ratelimit-reset'));
        const relative = headers.get('x-ratelimit-reset-after');
        const reset =
          relative == null && absolute > 0
            ? Math.max(0, absolute - (Number.isFinite(remoteTime) ? remoteTime : now))
            : seconds(relative);
        const remainingHeader = headers.get('x-ratelimit-remaining');
        const remaining = remainingHeader === null ? undefined : Number(remainingHeader);
        const routePause = remaining === 0 ? reset : 0;
        const retry = limited
          ? Math.max(
              seconds(headers.get('retry-after')),
              Math.ceil((details.retry_after ?? 0) * 1000),
            ) ||
            reset ||
            1000
          : 0;
        const pause = Math.max(routePause, retry);
        if (pause) {
          const floors = new Map<string, number>();
          const record = (key: string, ms: number) => {
            if (ms > 0) floors.set(key, Math.max(floors.get(key) ?? 0, ms));
          };
          for (const id of new Set([alias, scope.alias])) {
            record(bucket(id), routePause);
            if (!whole) record(raw === 'shared' ? shared(id) : bucket(id), retry);
          }
          if (whole) record(global, retry);
          await Promise.all(
            [...floors].map(([key, ms]) =>
              change(
                store,
                key,
                now,
                (row) => ({ ...row, pausedUntil: Math.max(row.pausedUntil ?? 0, now + ms) }),
                // Mongo's update preserves the later of the existing expiry and this interval.
                Math.max(retention, ms + 1000),
              ),
            ),
          );
        }
        // Publish the cooldown before either mapping write can fail. Every confirmation fences late headers.
        const ttl = Math.max(retention, pause + 1000);
        if (learned) {
          await Promise.all([
            store.observeBucket(mapping, learned, observedAt, ttl, now),
            store.observeBucket(hint, learned, observedAt, ttl, now),
          ]);
        } else if (pause && alias !== scope.alias) {
          await store.observeBucket(mapping, alias, observedAt, ttl, now);
        }
        let settled = false;
        if (reconcileRelease) {
          settled = await store.write(
            lease,
            claimed.version,
            { ...released(claimed, permit), version: randomUUID() },
            retention,
            now,
          );
          if (!settled) await reconcileRelease();
        }
        let reported = false;
        if (health && applicationId) {
          try {
            reported =
              (await deps.health(applicationId, health.token, health.invalid, health.at)) !== false;
          } catch {
            deps.warn?.('discord_pacer_health_unavailable');
          }
        }
        if (!settled)
          await change(
            store,
            lease,
            now,
            (row) => {
              if (!owns(row, permit)) return null;
              const next = released(row, permit);
              if (reported && healthTime(row) === health?.at) {
                next.healthPending = undefined;
                next.healthObservedAt = undefined;
                next.healthPausedUntil = undefined;
                next.healthKnown = true;
                next.healthTarget = target;
              }
              return next;
            },
            retention,
            claimed,
          );
        completed = true;
        if (status === 401 || status === 403 || (limited && raw !== 'shared')) {
          const name = ({ 401: 'invalid401', 403: 'invalid403', 429: 'invalid429' } as const)[
            status as 401 | 403 | 429
          ];
          const id = 'invalid/' + (target ?? scope.credential) + '/' + Math.floor(now / 600_000);
          void metrics(id, name, now, 1_200_000).catch(() =>
            deps.warn?.('discord_pacer_accounting_unavailable'),
          );
        }
        return response;
      } catch (error) {
        if (!response) throw error;
        deps.warn?.('discord_pacer_accounting_unavailable');
        // OAuth codes and webhook writes may already be consumed. Retain the lease for recovery.
        return response;
      } finally {
        if (!completed && !response) {
          try {
            const now = await store.now();
            await change(store, lease, now, (row) =>
              !owns(row, permit)
                ? null
                : {
                    ...released(row, permit),
                    ...(attempted &&
                      before?.openings &&
                      row.openings && {
                        openings: row.openings + 1,
                        pausedUntil: now + backoff(row.openings + 1),
                      }),
                  },
            );
          } catch {
            // The permit is bounded even when the database cannot record the failed attempt.
            deps.warn?.('discord_pacer_accounting_unavailable');
          }
        }
      }
    };
    signal.throwIfAborted();
    let cancel!: () => void;
    const aborted = new Promise<Response>((resolve, reject) => {
      cancel = () => (response ? resolve(response) : reject(signal.reason));
      signal.addEventListener('abort', cancel, { once: true });
    });
    const key = [instance, scope.credential, ...(read ? [scope.alias, scope.major] : [])].join('/');
    const execute = async () => {
      for (;;) {
        signal.throwIfAborted();
        const result = await (read
          ? queueRead(scope.credential, readConcurrency, signal, () => detachOnAbort(run(), signal))
          : run());
        if (typeof result !== 'function') return result;
        await result();
      }
    };
    const start = () => Promise.race([execute(), aborted]);
    const queued = read ? queueRead(key, 1, signal, start) : withKeyLock(key, start);
    const bounded = Promise.race([queued, aborted]).finally(() => {
      signal.removeEventListener('abort', cancel);
    });
    return Promise.race([bounded, acknowledged]);
  };
}
