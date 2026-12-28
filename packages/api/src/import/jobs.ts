import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConversationImportAction, ConversationImportJob } from 'librechat-data-provider';
import type { Archive, ExportSource } from './archive';
import type { DistributedLock } from '~/cache/lock';
import type { ConversationRecord } from './formats';
import { isConversationImportError } from '~/conversations/import';
import { isContentFilterError } from '~/middleware/contentFilter';
import { ZipBombError } from '~/files/documents/zipSafety';
import { InvalidExport, openExport } from './archive';
import { conversations } from './formats';

type StoredJob = ConversationImportJob & { aliveUntil?: number };

/** One of the server's limited import places. A job holds none while its preview waits. */
export interface ImportSlot {
  take(): boolean;
  free(): void;
}

export interface JobCache {
  get(key: string): Promise<StoredJob | undefined>;
  set(key: string, value: StoredJob, ttl: number): Promise<boolean>;
  delete(key: string): Promise<boolean>;
}

const terminal = new Set(['failed', 'completed', 'cancelled']);
const minute = 60_000;

function expired(job: StoredJob): boolean {
  return !terminal.has(job.state) && job.aliveUntil != null && job.aliveUntil <= Date.now();
}

export function importOwner({ id, tenantId }: { id: string; tenantId?: string }): string {
  return JSON.stringify([tenantId, id]);
}

/** Serialize short status transitions only. The worker that owns the file always reads it,
 * even when a different server receives confirmation or cancellation. */
export function createImportJobs(
  cache: JobCache,
  lock: DistributedLock,
): {
  start(key: string, leaseSeconds: number): Promise<ConversationImportJob | null | undefined>;
  get: JobCache['get'];
  act(
    key: string,
    id: string,
    action: ConversationImportAction,
  ): Promise<ConversationImportJob | null | undefined>;
  run(
    key: string,
    job: ConversationImportJob,
    input: Omit<ExportSource, 'signal'> & { release?: () => Promise<void>; slot?: ImportSlot },
    save: (row: ConversationRecord, archive: Archive) => Promise<boolean>,
  ): Promise<void>;
} {
  async function change(
    key: string,
    transition: (current?: ConversationImportJob) => ConversationImportJob | null | undefined,
    leaseSeconds?: number,
  ) {
    const name = 'conversation-import:' + key;
    let token = await lock.acquire(name, 10_000);
    for (let retry = 0; !token && retry < 10; retry++) {
      await delay(25);
      token = await lock.acquire(name, 10_000);
    }
    if (!token) {
      throw new Error('Import status unavailable');
    }
    try {
      const stored = await cache.get(key);
      const current: ConversationImportJob | undefined =
        stored && expired(stored) ? { ...stored, state: 'failed', error: 'expired' } : stored;
      const next = transition(current);
      const value = next ?? current;
      if (next === null) {
        await cache.delete(key);
      } else if (value && value !== stored) {
        // Keep a failed receipt after a worker stops, even if Redis survives a restart.
        // Remote status and control requests must not renew a worker's lease.
        const aliveUntil =
          leaseSeconds == null ? stored?.aliveUntil : Date.now() + leaseSeconds * 1000;
        const entry = { ...value, aliveUntil };
        if (!(await cache.set(key, entry, 65 * minute))) {
          throw new Error('Import status unavailable');
        }
      }
      return next;
    } finally {
      await lock.release(name, token);
    }
  }

  async function get(key: string) {
    const job = await cache.get(key);
    if (job && expired(job)) {
      return (await change(key, (current) => current)) ?? undefined;
    }
    return job;
  }

  function start(key: string, leaseSeconds: number) {
    return change(
      key,
      (current) => {
        if (current && !terminal.has(current.state)) {
          return;
        }
        return { id: randomUUID(), state: 'inspecting', total: 0, imported: 0, skipped: 0 };
      },
      leaseSeconds,
    );
  }

  function act(key: string, id: string, action: ConversationImportAction) {
    return change(key, (job) => {
      if (!job || job.id !== id) {
        return;
      }
      if (action === 'confirm' && job.state === 'ready') {
        return { ...job, state: 'importing' };
      }
      if (action === 'cancel' && !terminal.has(job.state)) {
        return { ...job, state: 'cancelling' };
      }
      if (action === 'dismiss' && terminal.has(job.state)) {
        return null;
      }
    });
  }

  async function run(
    key: string,
    job: ConversationImportJob,
    input: Omit<ExportSource, 'signal'> & { release?: () => Promise<void>; slot?: ImportSlot },
    save: (row: ConversationRecord, archive: Archive) => Promise<boolean>,
  ) {
    const { leaseSeconds, heartbeatSeconds } = input.limits;
    const controller = new AbortController();
    const source = { ...input, signal: controller.signal };
    let last = Date.now();
    const counts = { total: 0, imported: 0, skipped: 0 };
    async function publish(fields: Partial<ConversationImportJob>) {
      const result = await change(
        key,
        (current) => {
          if (!current || current.id !== job.id || terminal.has(current.state)) {
            return;
          }
          if (current.state === 'cancelling') {
            return { ...current, ...counts, state: 'cancelled' };
          }
          return { ...current, ...counts, ...fields };
        },
        leaseSeconds,
      );
      if (!result || result.state === 'cancelled') {
        controller.abort();
        source.signal.throwIfAborted();
      }
      last = Date.now();
    }

    // A single attachment store or database write can outlast the worker lease.
    // Only the worker renews it. Reading status must never keep a lost worker alive.
    const lostLease = new Error('Import lease renewal failed');
    const heartbeat = setInterval(
      () => {
        void change(
          key,
          (current) =>
            current?.id === job.id && !terminal.has(current.state) ? { ...current } : undefined,
          leaseSeconds,
        ).catch(() => controller.abort(lostLease));
      },
      Math.min(heartbeatSeconds, leaseSeconds / 2) * 1000,
    );
    heartbeat.unref();
    let archive: Archive | undefined;
    try {
      archive = await openExport(source);
      // The open handle pins the bytes even after unlink on POSIX. A stopped worker
      // releases them automatically, including while it waits for confirmation.
      if (process.platform !== 'win32') {
        await input.release?.();
      }
      let format: ConversationImportJob['format'];
      for await (const row of conversations(archive)) {
        format = row.format;
        counts.total++;
        if (Date.now() - last > 250) {
          await publish({ format });
          await delay(0);
        }
      }
      await publish({ state: 'ready', format });
      input.slot?.free();
      const deadline = Date.now() + input.limits.previewMinutes * minute;
      for (;;) {
        await delay(500, undefined, { signal: source.signal });
        const current = await cache.get(key);
        if (!current || current.id !== job.id || terminal.has(current.state)) {
          return;
        }
        if (current.state === 'importing') {
          break;
        }
        if (current.state === 'cancelling' || Date.now() >= deadline) {
          await publish({ state: 'failed', error: 'expired' });
          return;
        }
      }

      while (input.slot && !input.slot.take()) {
        await delay(500, undefined, { signal: source.signal });
        const current = await cache.get(key);
        if (current?.id !== job.id || current.state !== 'importing') {
          await publish({});
          return;
        }
      }

      for await (const row of conversations(archive)) {
        const current = await cache.get(key);
        if (current?.id !== job.id || current.state !== 'importing') {
          await publish({});
          return;
        }
        if (await save(row, archive)) {
          counts.imported++;
        } else {
          counts.skipped++;
        }
        if (Date.now() - last > 250) {
          await publish({});
          await delay(0);
        }
      }
      await publish({ state: 'completed' });
    } catch (error) {
      if (source.signal.aborted && source.signal.reason !== lostLease) {
        return;
      }
      let code: ConversationImportJob['error'] = 'failed';
      if (error instanceof ZipBombError) {
        code = 'limit';
      } else if (error instanceof InvalidExport || isConversationImportError(error)) {
        code = 'invalid';
      } else if (isContentFilterError(error)) {
        code = 'blocked';
      }
      try {
        await publish({ state: 'failed', error: code });
      } catch (failure) {
        if (!source.signal.aborted || source.signal.reason === lostLease) {
          throw failure;
        }
      }
    } finally {
      clearInterval(heartbeat);
      await archive?.close();
    }
  }

  return { start, act, run, get };
}
