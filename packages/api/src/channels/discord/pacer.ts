import { z } from 'zod';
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
import { evalScript } from '~/cache/redisScript';
import { detachOnAbort } from '~/utils/promises';
import { discordCredentialScope } from './keys';
import { withKeyLock } from '~/utils/keylock';

type Policy = DiscordChannelConfig['pacer'];
const retention = 24 * 60 * 60_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const state = z.strictObject({
  version: z.uuid(),
  permit: z.uuid().optional(),
  leasedUntil: z.number().optional(),
  pausedUntil: z.number().optional(),
  bucket: z.string().optional(),
  remaining: z.number().optional(),
  failures: z.number().optional(),
  healthPending: z.boolean().optional(),
  healthKnown: z.boolean().optional(),
  healthTarget: z.string().optional(),
  observedAt: z.number().optional(),
  openings: z.number().optional(),
  invalid401: z.number().optional(),
  invalid403: z.number().optional(),
  invalid429: z.number().optional(),
});
const cas = `
local value = redis.call('GET', KEYS[1])
if value then
  if cjson.decode(value).version ~= ARGV[1] then return 0 end
elseif ARGV[1] ~= '' then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;
type CounterStore = Pick<DiscordPaceStore, 'read' | 'write'>;
function rateStore(redis: RedisScriptClient | null, mongo: CounterStore): CounterStore {
  if (!redis) return mongo;
  const key = (id: string) => 'discord:pacer:' + id;
  return {
    async read(id) {
      const row = await evalScript(redis, "return redis.call('GET', KEYS[1])", 1, key(id));
      return row == null || row === false ? null : state.parse(JSON.parse(String(row)));
    },
    async write(id, version, next, ttl) {
      return (
        (await evalScript(redis, cas, 1, key(id), version ?? '', JSON.stringify(next), ttl)) === 1
      );
    },
  };
}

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
    credential,
    method,
    bot,
    auth,
    major,
    global: auth ? credential : 'unauthenticated',
    alias: 'route/' + digest(JSON.stringify([kind, method, template])),
  };
}

async function change(
  store: CounterStore,
  key: string,
  alter: (row: DiscordPaceState) => DiscordPaceState | null,
  ttl = retention,
  initial?: DiscordPaceState | null,
) {
  let row = initial === undefined ? await store.read(key) : initial;
  for (;;) {
    const next = alter(row ?? { version: '' });
    if (!next) return null;
    const saved = { ...next, version: randomUUID() };
    if (await store.write(key, row?.version, saved, ttl)) return saved;
    row = await store.read(key);
  }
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
  const metrics = rateStore(deps.redis, deps.mongo);
  const instance = randomUUID();
  let policyTimeout = discordChannelConfigSchema.shape.pacer.parse({}).timeoutMs;
  let policyObservedAt = -1;
  return async (url: string, init: RequestInit = {}, applicationId?: string): Promise<Response> => {
    init.signal?.throwIfAborted();
    const scope = route(url, init);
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
      let snapshot: DiscordPaceState;
      let observedAt = 0;
      let alias: string;
      let hintSnapshot: DiscordPaceState | null;
      let mappingSnapshot: DiscordPaceState | null;
      let contention = 15;
      for (;;) {
        signal.throwIfAborted();
        const [now, [guard, known, all, common]] = await Promise.all([
          deps.mongo.now(),
          rates.readMany([lease, mapping, global, hint]),
        ]);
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
                guard.observedAt ?? now,
              );
              if (recorded !== false)
                await change(deps.mongo, lease, (row) =>
                  row.openings && row.observedAt === guard.observedAt
                    ? { ...row, healthTarget: target, healthKnown: true, healthPending: undefined }
                    : null,
                );
            } catch {
              deps.warn?.('discord_pacer_accounting_unavailable');
            }
          }
          return suppressDiscordRequest(new Response(null, { status: 401 }));
        }
        const leasedUntil = guard?.leasedUntil ?? 0;
        if (leasedUntil > now) {
          await sleep(Math.min(contention, leasedUntil - now), undefined, { signal });
          contention = Math.min(125, contention * 2);
          continue;
        }
        alias = known?.bucket ?? scope.alias;
        const keys = [bucket(alias), shared(alias)];
        if (alias !== scope.alias) keys.push(bucket(scope.alias), shared(scope.alias));
        // A second credential can encounter the resource before it learns a private bucket.
        const hinted =
          common?.bucket && common.bucket !== alias ? shared(common.bucket) : undefined;
        if (hinted) keys.push(hinted);
        const floors = await rates.readMany(keys);
        const [local, resource] = floors;
        const previous = alias !== scope.alias ? floors[2] : undefined;
        const previousShared = alias !== scope.alias ? floors[3] : undefined;
        const commonUntil = hinted ? (floors[floors.length - 1]?.pausedUntil ?? 0) : 0;
        const until = Math.max(
          all?.pausedUntil ?? 0,
          local?.pausedUntil ?? 0,
          resource?.pausedUntil ?? 0,
          previous?.pausedUntil ?? 0,
          previousShared?.pausedUntil ?? 0,
          commonUntil,
        );
        if (until > now) {
          const pause = until - now;
          let limit = 'user';
          if (until === all?.pausedUntil) limit = 'global';
          else if (
            until === resource?.pausedUntil ||
            until === previousShared?.pausedUntil ||
            until === commonUntil
          )
            limit = 'shared';
          const limited = () =>
            Response.json(
              { retry_after: pause / 1000, global: limit === 'global' },
              {
                status: 429,
                headers: { 'Retry-After': String(pause / 1000), 'X-RateLimit-Scope': limit },
              },
            );
          return suppressDiscordRequest(limited());
        }
        observedAt = Math.max(now, (guard?.observedAt ?? 0) + 1);
        const next = {
          ...guard,
          observedAt,
          version: randomUUID(),
          permit,
          leasedUntil: now + pacer.timeoutMs + 5000,
        };
        if (await deps.mongo.write(lease, guard?.version, next, retention)) {
          before = guard;
          snapshot = next;
          mappingSnapshot = known ?? null;
          hintSnapshot = common ?? null;
          break;
        }
      }

      let attempted = false;
      let completed = false;
      let update: Partial<DiscordPaceState> = {};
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
        const rateBody = response.status === 429 ? discordRateBody(response.clone()) : undefined;
        // A provider can consume a successful mutation before its caller's deadline.
        // Return its headers while the credential lease still protects the accounting work.
        if (
          response.ok &&
          init.signal &&
          ['POST', 'PUT', 'PATCH', 'DELETE'].includes(scope.method)
        ) {
          received?.(response);
        }
        const now = await deps.mongo.now();
        const status = response.status;
        let health: { token: string; invalid: boolean } | undefined;
        if (scope.bot) {
          const failures = status === 401 ? (before?.failures ?? 0) + 1 : 0;
          const inconclusive = status >= 500 || status === 429;
          const opens =
            failures >= pacer.invalidThreshold ||
            (!!before?.openings && (status === 401 || inconclusive));
          const openings = opens ? (before?.openings ?? 0) + 1 : 0;
          const pauseMs = opens ? backoff(openings) : 0;
          const report = Boolean(
            applicationId &&
              (opens ||
                (before?.openings && !inconclusive) ||
                ((before?.healthPending ||
                  !before?.healthKnown ||
                  before.healthTarget !== target) &&
                  (response.ok || (before?.healthPending && status === 403)))),
          );
          update = {
            failures,
            openings,
            pausedUntil: now + pauseMs,
            ...(!applicationId && (opens || before?.openings) && { healthPending: true }),
          };
          const persist = report || status === 401 || Boolean(before?.failures || before?.openings);
          const accepted =
            persist &&
            (await change(
              deps.mongo,
              lease,
              (row) =>
                row.permit !== permit
                  ? null
                  : { ...row, ...update, ...(report && { healthPending: true }) },
              retention,
              snapshot,
            ));
          if (accepted) snapshot = accepted;
          if (accepted && report && scope.auth)
            health = { token: scope.auth.slice(4), invalid: opens };
        }
        const headers = response.headers;
        const learned = headers.get('x-ratelimit-bucket');
        if (learned) alias = learned;
        const limited = response.status === 429;
        const details = (await rateBody) ?? {};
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
        // Confirming the same bucket also fences an older response that arrives after its lease.
        const confirm = (key: string, bucket: string, snapshot: DiscordPaceState | null) =>
          change(
            rates,
            key,
            (row) => ((row.observedAt ?? 0) > observedAt ? null : { ...row, bucket, observedAt }),
            Math.max(retention, pause + 1000),
            snapshot,
          );
        if (learned) {
          await Promise.all([
            confirm(mapping, learned, mappingSnapshot),
            confirm(hint, learned, hintSnapshot),
          ]);
        } else if (pause && alias !== scope.alias) {
          await confirm(mapping, alias, mappingSnapshot);
        }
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
                rates,
                key,
                (row) => ({ ...row, pausedUntil: Math.max(row.pausedUntil ?? 0, now + ms) }),
                // Mongo's update preserves the later of the existing expiry and this interval.
                Math.max(retention, ms + 1000),
              ),
            ),
          );
        }
        let reported = false;
        if (health && applicationId) {
          try {
            reported =
              (await deps.health(applicationId, health.token, health.invalid, observedAt)) !==
              false;
          } catch {
            deps.warn?.('discord_pacer_health_unavailable');
          }
        }
        await change(
          deps.mongo,
          lease,
          (row) =>
            row.permit !== permit
              ? null
              : {
                  ...row,
                  ...update,
                  permit: undefined,
                  leasedUntil: 0,
                  healthPending: reported ? undefined : row.healthPending,
                  ...(reported && { healthKnown: true, healthTarget: target }),
                },
          retention,
          snapshot,
        );
        completed = true;
        if (status === 401 || status === 403 || (limited && raw !== 'shared')) {
          const name = ({ 401: 'invalid401', 403: 'invalid403', 429: 'invalid429' } as const)[
            status as 401 | 403 | 429
          ];
          const id = 'invalid/' + (target ?? scope.credential) + '/' + Math.floor(now / 600_000);
          void change(
            metrics,
            id,
            (row) => ({ ...row, [name]: (row[name] ?? 0) + 1 }),
            1_200_000,
          ).catch(() => deps.warn?.('discord_pacer_accounting_unavailable'));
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
            const now = await deps.mongo.now();
            await change(deps.mongo, lease, (row) =>
              row.permit !== permit
                ? null
                : {
                    ...row,
                    permit: undefined,
                    leasedUntil: 0,
                    ...(attempted &&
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
    const queued = withKeyLock(instance + '/' + scope.credential, () => {
      signal.throwIfAborted();
      return Promise.race([run(), aborted]);
    });
    const bounded = Promise.race([queued, aborted]).finally(() => {
      signal.removeEventListener('abort', cancel);
    });
    return Promise.race([bounded, acknowledged]);
  };
}
