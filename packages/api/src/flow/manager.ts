import { Keyv } from 'keyv';
import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import type { StoredDataNoRaw } from 'keyv';
import type { FlowSeal, FlowState, FlowMetadata, FlowManagerOptions } from './types';
import { PRESERVE_EMPTY_ARRAYS_LUA } from '../mcp/registry/cache/preserveEmptyArraysLua';
import { registerShutdownTask } from '../app/shutdown';
import { math } from '~/utils/math';

type CallbackClaim = 'claimed' | 'completed' | 'unavailable';

type GuardedMutationResult = 'updated' | 'stale' | 'missing';

export interface FlowLease {
  generation: number;
  release: () => Promise<void>;
  /**
   * Extends the lease while this owner still holds it. Resolves false once anyone else acquired
   * it after expiry, so a holder can tell an unbroken fence from a lapsed one.
   */
  renew?: () => Promise<boolean>;
}

/** The flow a waiter was monitoring disappeared before it settled. */
export class FlowStateNotFoundError extends Error {
  constructor(type: string) {
    super(`${type} Flow state not found`);
    this.name = 'FlowStateNotFoundError';
  }
}

interface InMemoryLeaseState {
  generation: number;
  owner?: string;
  purpose?: 'operation' | 'teardown';
  leaseUntil?: number;
  expiresAt?: number;
}

interface KeyvRedisStore {
  constructor: { name: string };
  namespace?: string;
  createKeyPrefix(key: string, namespace?: string): string;
  client?: {
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  };
}

const GUARDED_DELETE_FLOW = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local data = cjson.decode(raw)
local flow = data.value
if flow.createdAt ~= tonumber(ARGV[1]) then return -1 end
local state = flow.metadata and flow.metadata.state or ''
if state ~= ARGV[2] then return -1 end
redis.call('DEL', KEYS[1])
return 1
`;

const GUARDED_FLOW = `
${PRESERVE_EMPTY_ARRAYS_LUA}
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
-- Include the expected state, result or error message, and optional error name.
local sentinel = emptyArraySentinel(raw, ARGV[2], ARGV[3], ARGV[6])
local data = cjson.decode(protectEmptyArrays(raw, sentinel))
local flow = data.value
if flow.createdAt ~= tonumber(ARGV[1]) then return -1 end
local state = flow.metadata and flow.metadata.state or ''
if state ~= ARGV[2] then return -1 end
`;

const SAVE_FLOW = `
data.expires = tonumber(ARGV[4]) + tonumber(ARGV[5])
redis.call('SET', KEYS[1], restoreEmptyArrays(cjson.encode(data), sentinel), 'PX', ARGV[5])
return 1
`;

const GUARDED_FAIL_FLOW = `
${GUARDED_FLOW}
if flow.status ~= 'PENDING' or (ARGV[7] == '1' and flow.callbackClaimed) then return -1 end
flow.status = 'FAILED'
flow.error = ARGV[3]
flow.errorName = ARGV[6]
flow.failedAt = tonumber(ARGV[4])
${SAVE_FLOW}
`;

const GUARDED_CANCEL_FLOW = `
${GUARDED_FLOW}
if flow.status ~= 'PENDING' or flow.callbackClaimed or flow.cancel then return -1 end
flow.cancel = { at = tonumber(ARGV[4]), error = ARGV[3] }
redis.call('SET', KEYS[1], restoreEmptyArrays(cjson.encode(data), sentinel), 'KEEPTTL')
return 1
`;

const COMPLETE_FLOW = `
flow.status = 'COMPLETED'
flow.result = cjson.decode(protectEmptyArrays(ARGV[3], sentinel))
flow.completedAt = tonumber(ARGV[4])
${SAVE_FLOW}
`;

const GUARDED_COMPLETE_FLOW = `
${GUARDED_FLOW}
if flow.status ~= 'PENDING' then return -1 end
${COMPLETE_FLOW}
`;

/** Replaces either a pending or completed result for the exact observed attempt. This is used
 * when a fresher durable credential must win a race with the handler that loaded the old one. */
const GUARDED_SETTLE_FLOW = `${GUARDED_FLOW}${COMPLETE_FLOW}`;

/** Installs a new attempt only while the key is absent or still holds the attempt the caller
 * observed and decided to replace, so concurrent replacements run a single handler. The status
 * is part of the match because a replacement created in the same millisecond as the failure it
 * replaces shares its `createdAt`. A cancel made since the read refuses the replacement, and an
 * attempt observed as cancelled may have ended meanwhile. */
const CLAIM_FLOW = `
local raw = redis.call('GET', KEYS[1])
if raw then
  if ARGV[3] == '' then return 0 end
  local flow = cjson.decode(raw).value
  if flow.createdAt ~= tonumber(ARGV[3]) then return 0 end
  local state = flow.metadata and flow.metadata.state or ''
  if state ~= ARGV[4] then return 0 end
  if flow.status ~= ARGV[5] and not (ARGV[8] == '1' and flow.status == 'FAILED') then return 0 end
  if (flow.callbackClaimed == true) ~= (ARGV[6] == '1') then return 0 end
  if (flow.cancel ~= nil) ~= (ARGV[7] == '1') then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`;

/** Keep the existing deadline and serialize the snapshot in JS to preserve empty JSON arrays. */
const CLAIM_CALLBACK = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local data = cjson.decode(raw)
local flow = data.value
if flow.createdAt ~= tonumber(ARGV[1]) or not flow.metadata or flow.metadata.state ~= ARGV[2] then return 0 end
if flow.status == 'COMPLETED' then return 2 end
if flow.status ~= 'PENDING' or flow.callbackClaimed or flow.createdAt <= tonumber(ARGV[3]) then return 0 end
if flow.cancel and flow.cancel.at <= tonumber(ARGV[5]) then return 0 end
local expires = data.expires and ',"expires":' .. cjson.encode(data.expires) or ''
local value = ARGV[4]
-- A cancel recorded after the caller read the attempt stays on the record.
if flow.cancel and ARGV[6] == '0' then
  value = string.sub(value, 1, -2) .. ',"cancel":' .. cjson.encode(flow.cancel) .. '}'
end
redis.call('SET', KEYS[1], '{"value":' .. value .. expires .. '}', 'KEEPTTL')
return 1
`;

const RETIRE_CALLBACK_LOCATOR = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local flow = cjson.decode(raw).value
if flow.status ~= 'PENDING' or not flow.metadata or flow.metadata.flowId ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

const READ_LEASE_GENERATION = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local data = cjson.decode(raw)
if data.owner and data.purpose ~= 'operation' and data.leaseUntil and data.leaseUntil > tonumber(ARGV[1]) then return -1 end
return data.generation or 0
`;

const ACQUIRE_LEASE = `
local raw = redis.call('GET', KEYS[1])
local data = raw and cjson.decode(raw) or { generation = 0 }
local now = tonumber(ARGV[2])
if data.owner and data.leaseUntil and data.leaseUntil > now then return -2 end
local expected = tonumber(ARGV[3])
if expected >= 0 and data.generation ~= expected then return -1 end
if ARGV[4] == '1' then data.generation = data.generation + 1 end
data.owner = ARGV[1]
data.purpose = ARGV[7]
data.leaseUntil = now + tonumber(ARGV[5])
redis.call('SET', KEYS[1], cjson.encode(data), 'PX', ARGV[6])
return data.generation
`;

const RENEW_LEASE = `
local raw = redis.call('GET', KEYS[1])
if not raw then return -1 end
local data = cjson.decode(raw)
if data.owner ~= ARGV[1] then return -1 end
data.leaseUntil = tonumber(ARGV[2]) + tonumber(ARGV[3])
redis.call('SET', KEYS[1], cjson.encode(data), 'PX', ARGV[4])
return 1
`;

const RELEASE_LEASE = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local data = cjson.decode(raw)
if data.owner ~= ARGV[1] then return -1 end
data.owner = nil
data.purpose = nil
data.leaseUntil = nil
redis.call('SET', KEYS[1], cjson.encode(data), 'PX', ARGV[2])
return 1
`;

/**
 * Lifetime of a PENDING OAuth flow: how long the auth button stays valid and an
 * in-flight flow can be reused before it is replaced. Mirrors
 * `mcpConfig.OAUTH_HANDLING_TIMEOUT` (`MCP_OAUTH_HANDLING_TIMEOUT`) so the reuse
 * window matches the wait the server grants the user. Default: 10 minutes.
 */
export const PENDING_STALE_MS: number = math(
  process.env.MCP_OAUTH_HANDLING_TIMEOUT ?? 10 * 60 * 1000,
);

const SECONDS_THRESHOLD = 1e10;

/**
 * Normalizes an expiration timestamp to milliseconds.
 * Timestamps below 10 billion are assumed to be in seconds (valid until ~2286).
 */
export function normalizeExpiresAt(timestamp: number): number {
  return timestamp < SECONDS_THRESHOLD ? timestamp * 1000 : timestamp;
}

/**
 * Whether a cancel was asked for and no callback has claimed the attempt. Nothing new joins or
 * replays such an attempt, though its callback can still claim it until the cancel falls due.
 */
export function isFlowCancelled(
  flow: (Pick<FlowState, 'cancel' | 'callbackClaimed'> & { status: string }) | null | undefined,
): boolean {
  return flow?.status === 'PENDING' && flow.cancel != null && !flow.callbackClaimed;
}

export class FlowStateManager<T = unknown> {
  private static readonly inMemoryLeases = new Map<string, InMemoryLeaseState>();

  private static evictExpiredInMemoryLeases(now: number): void {
    for (const [key, lease] of this.inMemoryLeases) {
      if (lease.expiresAt != null && lease.expiresAt <= now) {
        this.inMemoryLeases.delete(key);
      }
    }
  }

  private keyv: Keyv;
  private ttl: number;
  private monitorTimeout: number;
  private retainedFailureTypes: Set<string>;
  private intervals: Set<NodeJS.Timeout>;
  private redisScriptExecutor?: FlowManagerOptions['redisScriptExecutor'];
  private seal?: FlowSeal;

  constructor(store: Keyv, options?: FlowManagerOptions) {
    if (!options) {
      options = { ttl: 60000 * 3 };
    }
    const {
      ci = false,
      ttl,
      monitorTimeout = ttl,
      retainedFailureTypes = [],
      redisScriptExecutor,
      seal,
    } = options;

    if (!ci && !(store instanceof Keyv)) {
      throw new Error('Invalid store provided to FlowStateManager');
    }

    this.ttl = ttl;
    this.monitorTimeout = monitorTimeout;
    this.retainedFailureTypes = new Set(retainedFailureTypes);
    this.redisScriptExecutor = redisScriptExecutor;
    this.seal = seal;
    this.keyv = store;
    this.intervals = new Set();

    if (!ci) {
      this.setupCleanupHandlers();
    }
  }

  private setupCleanupHandlers() {
    // Register cleanup with the centralized graceful-shutdown coordinator
    // (see ../app/shutdown.ts) rather than attaching direct signal
    // handlers — multiple competing handlers race the HTTP drain.
    registerShutdownTask('flow manager cleanup', () => {
      logger.info('Cleaning up FlowStateManager intervals...');
      this.intervals.forEach((interval) => clearInterval(interval));
      this.intervals.clear();
    });
  }

  /**
   * Flow keys are intentionally NOT tenant-scoped. OAuth callbacks arrive
   * without tenant ALS context (the provider redirect doesn't carry
   * X-Tenant-Id). Flow IDs are random UUIDs with no collision risk, and
   * flow data is ephemeral (TTL-bounded, no sensitive user content).
   */
  private getFlowKey(flowId: string, type: string): string {
    return `${type}:${flowId}`;
  }

  /** A flow whose credentials cannot be opened any more is dropped, so the next attempt starts anew. */
  private async read(flowKey: string): Promise<FlowState<T> | null> {
    const stored = (await this.keyv.get(flowKey)) as FlowState<T> | null;
    if (!stored || !this.seal) return stored;
    try {
      return (await this.seal.open(stored)) as FlowState<T>;
    } catch {
      logger.warn(`[${flowKey}] The credentials of this flow cannot be opened; dropping it`);
      const state = stored.metadata?.state;
      await this.deleteFlowIfCurrent(
        flowKey.slice(stored.type.length + 1),
        stored.type,
        stored.createdAt,
        typeof state === 'string' ? state : '',
      );
      return null;
    }
  }

  private async write(flowKey: string, state: FlowState, ttl: number): Promise<void> {
    await this.keyv.set(flowKey, this.seal ? await this.seal.seal(state) : state, ttl);
  }

  /** A result as it is stored, for the writes that change only a part of the flow. */
  private async toStored(type: string, result: T): Promise<unknown> {
    if (!this.seal) return result;
    const state: FlowState = { type, status: 'COMPLETED', metadata: {}, createdAt: 0, result };
    return (await this.seal.seal(state)).result;
  }

  /** Reads the generation used to reject work that crossed a teardown boundary. */
  async getLeaseGeneration(leaseId: string): Promise<number | null> {
    const flowKey = this.getFlowKey(leaseId, 'lease');
    const inMemoryKey = this.keyv.namespace ? `${this.keyv.namespace}:${flowKey}` : flowKey;
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const result = Number(
        await this.evalRedisScript(READ_LEASE_GENERATION, redisKey, [String(Date.now())]),
      );
      return result < 0 ? null : result;
    }
    const now = Date.now();
    FlowStateManager.evictExpiredInMemoryLeases(now);
    const current = FlowStateManager.inMemoryLeases.get(inMemoryKey);
    if (current?.owner && current.purpose !== 'operation' && (current.leaseUntil ?? 0) > now) {
      return null;
    }
    return current?.generation ?? 0;
  }

  /**
   * Acquires a cross-replica lease. `expectedGeneration` rejects an operation that started
   * before teardown; `advanceGeneration` is the teardown linearization point.
   */
  async acquireLease(
    leaseId: string,
    options: {
      expectedGeneration?: number;
      advanceGeneration?: boolean;
      leaseMs?: number;
      waitMs?: number;
    } = {},
  ): Promise<FlowLease | null> {
    const flowKey = this.getFlowKey(leaseId, 'lease');
    const inMemoryKey = this.keyv.namespace ? `${this.keyv.namespace}:${flowKey}` : flowKey;
    const redisKey = this.getRedisKey(flowKey);
    const owner = randomUUID();
    const leaseMs = options.leaseMs ?? 15 * 60_000;
    const waitUntil = Date.now() + (options.waitMs ?? 15_000);
    const retentionMs = 24 * 60 * 60_000;
    while (true) {
      const now = Date.now();
      FlowStateManager.evictExpiredInMemoryLeases(now);
      let result: number;
      if (redisKey) {
        result = Number(
          await this.evalRedisScript(ACQUIRE_LEASE, redisKey, [
            owner,
            String(now),
            String(options.expectedGeneration ?? -1),
            options.advanceGeneration ? '1' : '0',
            String(leaseMs),
            String(retentionMs),
            options.advanceGeneration ? 'teardown' : 'operation',
          ]),
        );
      } else {
        const current = FlowStateManager.inMemoryLeases.get(inMemoryKey) ?? { generation: 0 };
        if (current.owner && (current.leaseUntil ?? 0) > now) {
          result = -2;
        } else if (
          options.expectedGeneration !== undefined &&
          current.generation !== options.expectedGeneration
        ) {
          result = -1;
        } else {
          result = current.generation + (options.advanceGeneration ? 1 : 0);
          FlowStateManager.inMemoryLeases.set(inMemoryKey, {
            generation: result,
            owner,
            purpose: options.advanceGeneration ? 'teardown' : 'operation',
            leaseUntil: now + leaseMs,
            expiresAt: now + retentionMs,
          });
        }
      }
      if (result === -1) return null;
      if (result >= 0) {
        return {
          generation: result,
          release: async () => {
            if (redisKey) {
              await this.evalRedisScript(RELEASE_LEASE, redisKey, [owner, String(retentionMs)]);
              return;
            }
            const current = FlowStateManager.inMemoryLeases.get(inMemoryKey);
            if (current?.owner === owner) {
              FlowStateManager.inMemoryLeases.set(inMemoryKey, {
                generation: current.generation,
                expiresAt: Date.now() + retentionMs,
              });
            }
          },
          renew: async () => {
            const renewedAt = Date.now();
            if (redisKey) {
              const renewed = Number(
                await this.evalRedisScript(RENEW_LEASE, redisKey, [
                  owner,
                  String(renewedAt),
                  String(leaseMs),
                  String(retentionMs),
                ]),
              );
              return renewed === 1;
            }
            const current = FlowStateManager.inMemoryLeases.get(inMemoryKey);
            if (current?.owner !== owner) {
              return false;
            }
            FlowStateManager.inMemoryLeases.set(inMemoryKey, {
              ...current,
              leaseUntil: renewedAt + leaseMs,
              expiresAt: renewedAt + retentionMs,
            });
            return true;
          },
        };
      }
      if (Date.now() >= waitUntil) return null;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private getRedisKey(flowKey: string): string | null {
    const store = this.keyv.store as KeyvRedisStore;
    if (store?.constructor?.name !== 'KeyvRedis' || typeof store.createKeyPrefix !== 'function') {
      return null;
    }
    const key = this.keyv.namespace ? `${this.keyv.namespace}:${flowKey}` : flowKey;
    return store.createKeyPrefix(key, store.namespace);
  }

  private async evalRedisScript(script: string, key: string, args: string[]): Promise<unknown> {
    if (this.redisScriptExecutor) {
      return this.redisScriptExecutor(script, { keys: [key], arguments: args });
    }
    const store = this.keyv.store as KeyvRedisStore;
    if (typeof store.client?.eval !== 'function') {
      throw new Error('KeyvRedis store does not expose an atomic eval capability');
    }
    return store.client.eval(script, { keys: [key], arguments: args });
  }

  private static guardedResult(result: unknown): GuardedMutationResult {
    if (result === 1) {
      return 'updated';
    }
    return result === 0 ? 'missing' : 'stale';
  }

  private static isCurrentAttempt(
    flowState: FlowState | null | undefined,
    expectedCreatedAt: number,
    expectedState: string,
  ): boolean {
    return (
      flowState?.createdAt === expectedCreatedAt &&
      (typeof flowState.metadata?.state === 'string' ? flowState.metadata.state : '') ===
        expectedState
    );
  }

  private getInMemoryEntry(flowKey: string): {
    store: Map<string, string>;
    key: string;
    envelope: { value: FlowState; expires?: number };
  } | null {
    if (!(this.keyv instanceof Keyv) || !(this.keyv.store instanceof Map)) {
      return null;
    }
    const key = this.keyv.namespace ? `${this.keyv.namespace}:${flowKey}` : flowKey;
    const raw = this.keyv.store.get(key);
    if (typeof raw !== 'string') {
      return null;
    }
    const envelope = JSON.parse(raw) as { value: FlowState; expires?: number };
    if (envelope.expires != null && envelope.expires <= Date.now()) {
      this.keyv.store.delete(key);
      return null;
    }
    return {
      store: this.keyv.store as Map<string, string>,
      key,
      envelope,
    };
  }

  /** Deletes a flow only while it still represents the caller's observed attempt. */
  async deleteFlowIfCurrent(
    flowId: string,
    type: string,
    expectedCreatedAt: number,
    expectedState = '',
  ): Promise<GuardedMutationResult> {
    const flowKey = this.getFlowKey(flowId, type);
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const result = await this.evalRedisScript(GUARDED_DELETE_FLOW, redisKey, [
        String(expectedCreatedAt),
        expectedState,
      ]);
      return FlowStateManager.guardedResult(result);
    }

    const memoryEntry = this.getInMemoryEntry(flowKey);
    if (memoryEntry) {
      if (
        !FlowStateManager.isCurrentAttempt(
          memoryEntry.envelope.value,
          expectedCreatedAt,
          expectedState,
        )
      ) {
        return 'stale';
      }
      return memoryEntry.store.delete(memoryEntry.key) ? 'updated' : 'missing';
    }

    /** As stored: only which attempt it is counts here. */
    const current = (await this.keyv.get(flowKey)) as FlowState | undefined;
    if (!current) {
      return 'missing';
    }
    if (!FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState)) {
      return 'stale';
    }
    return (await this.keyv.delete(flowKey)) ? 'updated' : 'missing';
  }

  /**
   * Fails a flow only while it still represents the caller's observed attempt. With `unclaimed`,
   * an attempt a callback has claimed is left to finish.
   */
  async failFlowIfCurrent(
    flowId: string,
    type: string,
    expectedCreatedAt: number,
    expectedState: string,
    error: Error | string,
    ttl: number = this.ttl,
    unclaimed = false,
  ): Promise<GuardedMutationResult> {
    const flowKey = this.getFlowKey(flowId, type);
    const message = error instanceof Error ? error.message : error;
    const errorName = error instanceof Error ? error.name : 'Error';
    const failedAt = Date.now();
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const result = await this.evalRedisScript(GUARDED_FAIL_FLOW, redisKey, [
        String(expectedCreatedAt),
        expectedState,
        message,
        String(failedAt),
        String(ttl),
        errorName,
        unclaimed ? '1' : '0',
      ]);
      return FlowStateManager.guardedResult(result);
    }

    const memoryEntry = this.getInMemoryEntry(flowKey);
    if (memoryEntry) {
      const current = memoryEntry.envelope.value;
      if (!FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState)) {
        return 'stale';
      }
      if (current.status !== 'PENDING' || (unclaimed && current.callbackClaimed)) {
        return 'stale';
      }
      memoryEntry.envelope.value = {
        ...current,
        status: 'FAILED',
        error: message,
        errorName,
        failedAt,
      };
      memoryEntry.envelope.expires = failedAt + ttl;
      memoryEntry.store.set(memoryEntry.key, JSON.stringify(memoryEntry.envelope));
      return 'updated';
    }

    const current = await this.read(flowKey);
    if (!current) {
      return 'missing';
    }
    if (!FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState)) {
      return 'stale';
    }
    if (current.status !== 'PENDING' || (unclaimed && current.callbackClaimed)) {
      return 'stale';
    }
    const updatedState: FlowState<T> = {
      ...current,
      status: 'FAILED',
      error: message,
      errorName,
      failedAt,
    };
    await this.write(flowKey, updatedState, ttl);
    return 'updated';
  }

  /**
   * Asks a pending, unclaimed attempt to end at `cancel.at`, keeping the first such request.
   * Once due it is ended by whoever waits on or reads the flow, so no timer has to survive in any
   * one process.
   */
  async cancelFlowIfCurrent(
    flowId: string,
    type: string,
    expectedCreatedAt: number,
    expectedState: string,
    cancel: NonNullable<FlowState['cancel']>,
  ): Promise<GuardedMutationResult> {
    const flowKey = this.getFlowKey(flowId, type);
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const result = await this.evalRedisScript(GUARDED_CANCEL_FLOW, redisKey, [
        String(expectedCreatedAt),
        expectedState,
        cancel.error,
        String(cancel.at),
      ]);
      return FlowStateManager.guardedResult(result);
    }

    const memoryEntry = this.getInMemoryEntry(flowKey);
    const current = memoryEntry ? memoryEntry.envelope.value : await this.read(flowKey);
    if (!current) {
      return 'missing';
    }
    if (
      !FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState) ||
      current.status !== 'PENDING' ||
      current.callbackClaimed ||
      current.cancel
    ) {
      return 'stale';
    }
    if (memoryEntry) {
      memoryEntry.envelope.value = { ...current, cancel };
      memoryEntry.store.set(memoryEntry.key, JSON.stringify(memoryEntry.envelope));
      return 'updated';
    }
    await this.write(flowKey, { ...current, cancel }, this.ttl);
    return 'updated';
  }

  /** Completes a flow only while it still represents the caller's observed attempt. */
  async completeFlowIfCurrent(
    flowId: string,
    type: string,
    expectedCreatedAt: number,
    expectedState: string,
    result: T,
  ): Promise<GuardedMutationResult> {
    const flowKey = this.getFlowKey(flowId, type);
    const completedAt = Date.now();
    const stored = await this.toStored(type, result);
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const guardedResult = await this.evalRedisScript(GUARDED_COMPLETE_FLOW, redisKey, [
        String(expectedCreatedAt),
        expectedState,
        JSON.stringify(stored) ?? 'null',
        String(completedAt),
        String(this.ttl),
      ]);
      return FlowStateManager.guardedResult(guardedResult);
    }

    const memoryEntry = this.getInMemoryEntry(flowKey);
    if (memoryEntry) {
      const current = memoryEntry.envelope.value;
      if (!FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState)) {
        return 'stale';
      }
      if (current.status !== 'PENDING') {
        return 'stale';
      }
      memoryEntry.envelope.value = {
        ...current,
        status: 'COMPLETED',
        result: stored,
        completedAt,
      };
      memoryEntry.envelope.expires = completedAt + this.ttl;
      memoryEntry.store.set(memoryEntry.key, JSON.stringify(memoryEntry.envelope));
      return 'updated';
    }

    const current = await this.read(flowKey);
    if (!current) {
      return 'missing';
    }
    if (!FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState)) {
      return 'stale';
    }
    if (current.status !== 'PENDING') {
      return 'stale';
    }
    await this.write(flowKey, { ...current, status: 'COMPLETED', result, completedAt }, this.ttl);
    return 'updated';
  }

  /** Publishes an authoritative result for the exact observed attempt even if its handler settled
   * while the caller was committing a fresher durable value. A replacement attempt is untouched. */
  async settleFlowIfCurrent(
    flowId: string,
    type: string,
    expectedCreatedAt: number,
    expectedState: string,
    result: T,
  ): Promise<GuardedMutationResult> {
    const flowKey = this.getFlowKey(flowId, type);
    const completedAt = Date.now();
    const stored = await this.toStored(type, result);
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const guardedResult = await this.evalRedisScript(GUARDED_SETTLE_FLOW, redisKey, [
        String(expectedCreatedAt),
        expectedState,
        JSON.stringify(stored) ?? 'null',
        String(completedAt),
        String(this.ttl),
      ]);
      return FlowStateManager.guardedResult(guardedResult);
    }

    const settle = (current: FlowState, value: unknown): FlowState | null => {
      if (!FlowStateManager.isCurrentAttempt(current, expectedCreatedAt, expectedState)) {
        return null;
      }
      return { ...current, status: 'COMPLETED', result: value, completedAt };
    };
    const memoryEntry = this.getInMemoryEntry(flowKey);
    if (memoryEntry) {
      const updated = settle(memoryEntry.envelope.value, stored);
      if (updated == null) {
        return 'stale';
      }
      memoryEntry.envelope.value = updated;
      memoryEntry.envelope.expires = completedAt + this.ttl;
      memoryEntry.store.set(memoryEntry.key, JSON.stringify(memoryEntry.envelope));
      return 'updated';
    }

    const current = await this.read(flowKey);
    if (!current) {
      return 'missing';
    }
    const updated = settle(current, result);
    if (updated == null) {
      return 'stale';
    }
    await this.write(flowKey, updated, this.ttl);
    return 'updated';
  }

  private isTokenExpired(flowState: FlowState<T> | null | undefined): boolean {
    if (!flowState?.result || typeof flowState.result !== 'object') {
      return false;
    }

    if (!('expires_at' in flowState.result)) {
      return false;
    }

    const expiresAt = (flowState.result as { expires_at: unknown }).expires_at;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
      return false;
    }

    return normalizeExpiresAt(expiresAt) < Date.now();
  }

  /**
   * Stores initial PENDING flow state without starting the monitor loop.
   * Use this when you need to guarantee the state is persisted before
   * performing an action (e.g., an OAuth redirect), then call createFlow()
   * separately to start monitoring for completion. `ttl` is how long it waits, in milliseconds,
   * where that differs from the other flows.
   */
  async initFlow(
    flowId: string,
    type: string,
    metadata: FlowMetadata = {},
    ttl: number = this.ttl,
  ): Promise<void> {
    const flowKey = this.getFlowKey(flowId, type);
    const initialState: FlowState = {
      type,
      status: 'PENDING',
      metadata,
      createdAt: Date.now(),
    };
    logger.debug(`[${flowKey}] Storing initial flow state`);
    await this.write(flowKey, initialState, ttl);
  }

  /** Installs an authorization attempt without replacing a concurrent winner. */
  async initFlowIfCurrent(
    flowId: string,
    type: string,
    metadata: FlowMetadata,
    observed: FlowState<T> | null,
  ): Promise<boolean> {
    return this.claimFlow(
      this.getFlowKey(flowId, type),
      { type, status: 'PENDING', metadata, createdAt: Date.now() },
      observed ?? undefined,
    );
  }

  /** Replace the live locator with a bounded receipt that cannot admit another callback. */
  async retireCallbackLocator(state: string, type: string, flowId: string): Promise<boolean> {
    const key = this.getFlowKey(state, type);
    const createdAt = Date.now();
    const value: FlowState = {
      type,
      status: 'COMPLETED',
      metadata: { replayFlowId: flowId },
      createdAt,
    };
    const receipt = JSON.stringify({ value, expires: createdAt + this.ttl });
    const redisKey = this.getRedisKey(key);
    if (redisKey) {
      const result = await this.evalRedisScript(RETIRE_CALLBACK_LOCATOR, redisKey, [
        flowId,
        receipt,
        String(this.ttl),
      ]);
      return result === 1;
    }
    const entry = this.getInMemoryEntry(key);
    const current = entry?.envelope.value;
    if (!entry || current?.status !== 'PENDING' || current.metadata?.flowId !== flowId) {
      return false;
    }
    entry.store.set(entry.key, receipt);
    return true;
  }

  /** Ends a cancelled attempt ahead of its deadline, unless a callback has claimed it. */
  async endCancelledFlow(flowId: string, type: string, flow: FlowState<T>): Promise<void> {
    if (!isFlowCancelled(flow)) {
      return;
    }
    const state = flow.metadata?.state;
    await this.failFlowIfCurrent(
      flowId,
      type,
      flow.createdAt,
      typeof state === 'string' ? state : '',
      flow.cancel!.error,
      this.ttl,
      true,
    );
  }

  /** Ends a cancelled attempt once its deadline passes; true when it was due. */
  private async endDueCancel(flowId: string, type: string, flow: FlowState<T>): Promise<boolean> {
    if (!isFlowCancelled(flow) || flow.cancel!.at > Date.now()) {
      return false;
    }
    await this.endCancelledFlow(flowId, type, flow);
    return true;
  }

  /** Claims the exact pending attempt without extending its deadline. */
  async claimCallback(flowId: string, observed: FlowState<T>): Promise<CallbackClaim> {
    const { type, createdAt, metadata } = observed;
    const state = metadata?.state;
    if (typeof state !== 'string' || !state || !Number.isFinite(createdAt)) {
      return 'unavailable';
    }
    const flowKey = this.getFlowKey(flowId, type);
    const now = Date.now();
    const cutoff = now - PENDING_STALE_MS;
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const claimed: FlowState = { ...observed, callbackClaimed: true };
      const stored = this.seal ? await this.seal.seal(claimed) : claimed;
      const result = await this.evalRedisScript(CLAIM_CALLBACK, redisKey, [
        String(createdAt),
        state,
        String(cutoff),
        JSON.stringify(stored),
        String(Date.now()),
        observed.cancel ? '1' : '0',
      ]);
      if (result === 1) return 'claimed';
      return result === 2 ? 'completed' : 'unavailable';
    }

    const entry = this.getInMemoryEntry(flowKey);
    const current = entry?.envelope.value;
    if (!entry || !current || !FlowStateManager.isCurrentAttempt(current, createdAt, state)) {
      return 'unavailable';
    }
    if (current.status === 'COMPLETED') {
      return 'completed';
    }
    const due = current.cancel != null && current.cancel.at <= now;
    if (current.status !== 'PENDING' || current.callbackClaimed || createdAt <= cutoff || due) {
      return 'unavailable';
    }
    current.callbackClaimed = true;
    entry.store.set(entry.key, JSON.stringify(entry.envelope));
    return 'claimed';
  }

  /**
   * Creates a new flow and waits for its completion
   */
  async createFlow(
    flowId: string,
    type: string,
    metadata: FlowMetadata = {},
    signal?: AbortSignal,
    createIfMissing = true,
  ): Promise<T> {
    const flowKey = this.getFlowKey(flowId, type);

    let existingState = await this.read(flowKey);
    if (existingState) {
      logger.debug(`[${flowKey}] Flow already exists`);
      return this.monitorFlow(flowKey, type, signal, true, existingState);
    }

    await new Promise((resolve) => setTimeout(resolve, 250));

    existingState = await this.read(flowKey);
    if (existingState) {
      logger.debug(`[${flowKey}] Flow exists on 2nd check`);
      return this.monitorFlow(flowKey, type, signal, true, existingState);
    }

    if (!createIfMissing) {
      throw new Error(`${type} flow not found`);
    }

    const initialState: FlowState = {
      type,
      status: 'PENDING',
      metadata,
      createdAt: Date.now(),
    };

    logger.debug(`[${flowKey}] Creating initial flow state`);
    await this.write(flowKey, initialState, this.ttl);
    return this.monitorFlow(flowKey, type, signal, true, initialState);
  }

  /**
   * Waits for the flow to settle. An owner that aborts takes its flow down with it; a joiner that
   * aborts leaves the flow to the attempt that owns it and to the other waiters.
   */
  private monitorFlow(
    flowKey: string,
    type: string,
    signal: AbortSignal | undefined,
    ownsFlow: boolean,
    /** The attempt waited on. */
    attempt: FlowState,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const flowId = flowKey.slice(type.length + 1);
      /** A replacement can share the attempt's `createdAt`, so its state tells them apart. */
      const waited = typeof attempt.metadata?.state === 'string' ? attempt.metadata.state : '';
      const checkInterval = 2000;
      let isCleanedUp = false;
      let intervalId: NodeJS.Timeout | null = null;
      let missingStateRetried = false;
      let isRetrying = false;

      // Cleanup function to avoid duplicate cleanup
      const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        if (intervalId) {
          clearInterval(intervalId);
          this.intervals.delete(intervalId);
        }
        if (signal && abortHandler) {
          signal.removeEventListener('abort', abortHandler);
        }
      };

      // Immediate abort handler - responds instantly to abort signal
      const abortHandler = async () => {
        cleanup();
        logger.warn(`[${flowKey}] Flow aborted (immediate)`);
        const message = `${type} flow aborted`;
        if (ownsFlow) {
          try {
            await this.keyv.delete(flowKey);
          } catch {
            // Ignore delete errors during abort
          }
        }
        reject(new Error(message));
      };

      // Register abort handler immediately if signal provided
      if (signal) {
        if (signal.aborted) {
          // Already aborted, reject immediately
          cleanup();
          reject(new Error(`${type} flow aborted`));
          return;
        }
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      intervalId = setInterval(async () => {
        if (isCleanedUp || isRetrying) return;

        try {
          let flowState = await this.read(flowKey);

          if (!flowState) {
            if (!missingStateRetried) {
              missingStateRetried = true;
              isRetrying = true;
              logger.warn(
                `[${flowKey}] Flow state not found, retrying once after 500ms (race recovery)`,
              );
              await new Promise((r) => setTimeout(r, 500));
              flowState = await this.read(flowKey);
              isRetrying = false;
            }

            if (!flowState) {
              cleanup();
              logger.error(`[${flowKey}] Flow state not found after retry`);
              reject(new FlowStateNotFoundError(type));
              return;
            }
          }

          if (signal?.aborted) {
            cleanup();
            logger.warn(`[${flowKey}] Flow aborted`);
            const message = `${type} flow aborted`;
            if (ownsFlow) {
              await this.keyv.delete(flowKey);
            }
            reject(new Error(message));
            return;
          }

          /** A new connect replaced a cancelled attempt: its outcome is not this wait's. */
          if (
            flowState.replaced &&
            !FlowStateManager.isCurrentAttempt(flowState, attempt.createdAt, waited)
          ) {
            cleanup();
            reject(new Error(flowState.replaced));
            return;
          }

          /** The next check reads how a cancelled flow ended. */
          if (await this.endDueCancel(flowId, type, flowState)) {
            return;
          }

          if (flowState.status !== 'PENDING') {
            cleanup();
            logger.debug(`[${flowKey}] Flow completed`);

            if (flowState.status === 'COMPLETED' && flowState.result !== undefined) {
              resolve(flowState.result);
            } else if (flowState.status === 'FAILED') {
              if (!this.retainedFailureTypes.has(type)) {
                await this.keyv.delete(flowKey);
              }
              const error = new Error(flowState.error ?? `${type} flow failed`);
              error.name = flowState.errorName ?? 'Error';
              reject(error);
            }
            return;
          }

          const elapsedTime = Date.now() - flowState.createdAt;
          if (elapsedTime >= this.monitorTimeout) {
            cleanup();
            logger.error(
              `[${flowKey}] Flow timed out | Elapsed time: ${elapsedTime} | Timeout: ${this.monitorTimeout}`,
            );
            const message = isFlowCancelled(flowState)
              ? flowState.cancel!.error
              : `${type} flow timed out`;
            if (this.retainedFailureTypes.has(type)) {
              const remainingTtl = Math.max(1, this.ttl - elapsedTime);
              const state = flowState.metadata?.state;
              await this.failFlowIfCurrent(
                flowId,
                type,
                flowState.createdAt,
                typeof state === 'string' ? state : '',
                message,
                remainingTtl,
              );
            } else {
              await this.keyv.delete(flowKey);
            }
            reject(new Error(message));
            return;
          }
          logger.debug(`[${flowKey}] Flow state elapsed time: ${elapsedTime}, checking again...`);
        } catch (error) {
          logger.error(`[${flowKey}] Error checking flow state:`, error);
          cleanup();
          reject(error);
        }
      }, checkInterval);

      this.intervals.add(intervalId);
    });
  }

  /**
   * Completes a flow successfully
   */
  async completeFlow(flowId: string, type: string, result: T): Promise<boolean> {
    const flowKey = this.getFlowKey(flowId, type);
    const flowState = await this.read(flowKey);

    if (!flowState) {
      logger.warn(
        `[FlowStateManager] completeFlow: flow not found — key=${flowKey}. ` +
          'Possible causes: flow TTL expired before callback arrived, flow was never created, or ' +
          'the callback is routing to a different instance without shared Keyv storage.',
        { flowId, type },
      );
      return false;
    }

    /** Prevent duplicate completion */
    if (flowState.status === 'COMPLETED') {
      logger.debug(
        '[FlowStateManager] Flow already completed, skipping to prevent duplicate completion',
        {
          flowId,
          type,
        },
      );
      return true;
    }

    const updatedState: FlowState<T> = {
      ...flowState,
      status: 'COMPLETED',
      result,
      completedAt: Date.now(),
    };

    await this.write(flowKey, updatedState, this.ttl);

    logger.debug('[FlowStateManager] Flow completed successfully', {
      flowId,
      type,
    });

    return true;
  }

  /**
   * Checks if a flow is stale based on its age and status
   * @param flowId - The flow identifier
   * @param type - The flow type
   * @param staleThresholdMs - Age in milliseconds after which a non-pending flow is considered stale (default: 2 minutes)
   * @returns Object with isStale boolean and age in milliseconds
   */
  async isFlowStale(
    flowId: string,
    type: string,
    staleThresholdMs: number = PENDING_STALE_MS,
  ): Promise<{ isStale: boolean; age: number; status?: string }> {
    const flowKey = this.getFlowKey(flowId, type);
    const flowState = await this.read(flowKey);

    if (!flowState) {
      return { isStale: false, age: 0 };
    }

    if (flowState.status === 'PENDING') {
      return { isStale: false, age: 0, status: flowState.status };
    }

    const completedAt = flowState.completedAt || flowState.failedAt;
    const createdAt = flowState.createdAt;

    let flowAge = 0;
    if (completedAt) {
      flowAge = Date.now() - completedAt;
    } else if (createdAt) {
      flowAge = Date.now() - createdAt;
    }

    return {
      isStale: flowAge > staleThresholdMs,
      age: flowAge,
      status: flowState.status,
    };
  }

  /**
   * Marks a flow as failed
   */
  async failFlow(flowId: string, type: string, error: Error | string): Promise<boolean> {
    const flowKey = this.getFlowKey(flowId, type);
    const flowState = await this.read(flowKey);

    if (!flowState) {
      return false;
    }

    if (flowState.status === 'COMPLETED') {
      logger.debug(
        '[FlowStateManager] Flow already completed, skipping failure to prevent overwrite',
        {
          flowId,
          type,
        },
      );
      return true;
    }

    const updatedState: FlowState = {
      ...flowState,
      status: 'FAILED',
      error: error instanceof Error ? error.message : error,
      errorName: error instanceof Error ? error.name : 'Error',
      failedAt: Date.now(),
    };

    await this.write(flowKey, updatedState, this.ttl);
    return true;
  }

  /**
   * Gets current flow state
   */
  async getFlowState(flowId: string, type: string): Promise<StoredDataNoRaw<FlowState<T>> | null> {
    const flowKey = this.getFlowKey(flowId, type);
    const flow = await this.read(flowKey);
    if (flow && (await this.endDueCancel(flowId, type, flow))) {
      return this.read(flowKey);
    }
    return flow;
  }

  /**
   * Creates a new flow and waits for its completion, only executing the handler if no existing flow is found
   * @param flowId - The ID of the flow
   * @param type - The type of flow
   * @param handler - Async function to execute if no existing flow is found
   * @param signal - Optional AbortSignal to cancel the flow
   */
  async createFlowWithHandler(
    flowId: string,
    type: string,
    handler: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const flowKey = this.getFlowKey(flowId, type);
    let observed = await this.read(flowKey);
    let joined = this.joinExistingFlow(flowKey, type, observed, signal);
    if (joined) {
      return joined;
    }

    if (!this.claimsAtomically(flowKey)) {
      await new Promise((resolve) => setTimeout(resolve, 250));

      observed = await this.read(flowKey);
      joined = this.joinExistingFlow(flowKey, type, observed, signal);
      if (joined) {
        return joined;
      }
    }

    const initialState: FlowState = {
      type,
      status: 'PENDING',
      metadata: {},
      createdAt: Date.now(),
    };
    if (!(await this.claimFlow(flowKey, initialState, observed))) {
      logger.debug(`[${flowKey}] Flow was claimed by a concurrent attempt; joining it`);
      return this.createFlowWithHandler(flowId, type, handler, signal);
    }
    logger.debug(`[${flowKey}] Creating initial flow state`);

    try {
      const result = await handler();
      await this.completeFlowIfCurrent(flowId, type, initialState.createdAt, '', result);
      const completedState = await this.read(flowKey);
      if (completedState?.status === 'COMPLETED' && completedState.result !== undefined) {
        return completedState.result;
      }
      return result;
    } catch (error) {
      await this.failFlowIfCurrent(
        flowId,
        type,
        initialState.createdAt,
        '',
        error instanceof Error ? error : new Error(String(error)),
      );
      const settledState = await this.read(flowKey);
      if (
        settledState?.status === 'COMPLETED' &&
        settledState.result !== undefined &&
        FlowStateManager.isCurrentAttempt(settledState, initialState.createdAt, '')
      ) {
        return settledState.result;
      }
      throw error;
    }
  }

  /**
   * A completed result is served as it stands and a pending attempt is monitored, as is a failure
   * of a retained type. A failure of any other type only lingers because its own attempt already
   * returned it, so the next attempt replaces it instead of waiting on it.
   */
  private joinExistingFlow(
    flowKey: string,
    type: string,
    existingState: FlowState<T> | null | undefined,
    signal?: AbortSignal,
  ): Promise<T> | undefined {
    if (!existingState || this.isTokenExpired(existingState)) {
      return undefined;
    }
    if (existingState.status === 'FAILED' && !this.retainedFailureTypes.has(type)) {
      return undefined;
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`${type} flow aborted`));
    }
    if (existingState.status === 'COMPLETED') {
      logger.debug(`[${flowKey}] Serving completed flow result`);
      return Promise.resolve(existingState.result as T);
    }
    logger.debug(`[${flowKey}] Flow already exists with valid token`);
    return this.monitorFlow(flowKey, type, signal, false, existingState);
  }

  /** Redis and the default in-memory store install an attempt atomically; other stores cannot. */
  private claimsAtomically(flowKey: string): boolean {
    return (
      this.getRedisKey(flowKey) != null ||
      (this.keyv instanceof Keyv && this.keyv.store instanceof Map)
    );
  }

  /**
   * Installs `initialState` only while the key is absent or still holds `observed`, the attempt
   * the caller read and decided to replace. A store without an atomic primitive installs it
   * unconditionally, as before.
   */
  private async claimFlow(
    flowKey: string,
    initialState: FlowState,
    observed: FlowState<T> | null | undefined,
  ): Promise<boolean> {
    const observedState =
      typeof observed?.metadata?.state === 'string' ? observed.metadata.state : '';
    const replaced = observed?.callbackClaimed ? undefined : observed?.cancel?.error;
    const next: FlowState = replaced ? { ...initialState, replaced } : initialState;
    const envelope = JSON.stringify({
      value: this.seal ? await this.seal.seal(next) : next,
      expires: initialState.createdAt + this.ttl,
    });
    const redisKey = this.getRedisKey(flowKey);
    if (redisKey) {
      const claimed = await this.evalRedisScript(CLAIM_FLOW, redisKey, [
        envelope,
        String(this.ttl),
        observed ? String(observed.createdAt) : '',
        observedState,
        observed?.status ?? '',
        observed?.callbackClaimed ? '1' : '0',
        observed?.cancel ? '1' : '0',
        isFlowCancelled(observed) ? '1' : '0',
      ]);
      return Number(claimed) === 1;
    }

    if (this.keyv instanceof Keyv && this.keyv.store instanceof Map) {
      const current = this.getInMemoryEntry(flowKey);
      const held = current?.envelope.value;
      if (
        held &&
        (!observed ||
          (held.status !== observed.status &&
            !(isFlowCancelled(observed) && held.status === 'FAILED')) ||
          Boolean(held.callbackClaimed) !== Boolean(observed.callbackClaimed) ||
          Boolean(held.cancel) !== Boolean(observed.cancel) ||
          !FlowStateManager.isCurrentAttempt(held, observed.createdAt, observedState))
      ) {
        return false;
      }
      const key = this.keyv.namespace ? `${this.keyv.namespace}:${flowKey}` : flowKey;
      this.keyv.store.set(key, envelope);
      return true;
    }

    await this.write(flowKey, next, this.ttl);
    return true;
  }

  /**
   * Deletes a flow state
   */
  async deleteFlow(flowId: string, type: string): Promise<boolean> {
    const flowKey = this.getFlowKey(flowId, type);
    try {
      await this.keyv.delete(flowKey);
      logger.debug(`[${flowKey}] Flow deleted`);
      return true;
    } catch (error) {
      logger.error(`[${flowKey}] Error deleting flow:`, error);
      return false;
    }
  }
}
