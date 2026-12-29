import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ProcessPresenceMethods } from '@librechat/data-schemas';

/**
 * How long a renewal lasts: longer than a database failover or a stalled event loop. A process is
 * gone two beats after its record ran out, so that one which is only late does not count.
 */
const TTL_MS = 90_000;
const BEAT_MS = 15_000;

/** Ends what a gone process left of one kind. True while something of it is left. */
export type LostWorkEnder = (processId: string) => Promise<boolean>;

export interface ProcessPresenceDependencies extends ProcessPresenceMethods {
  onError: (error: unknown) => void;
  /** True while this process drains its own runs before it exits: it then only renews. */
  isDraining?: () => boolean;
  publicationFloor?: () => Date;
  ttlMs?: number;
  beatMs?: number;
}

export interface ProcessPresence {
  /** This process's id, for a run to name. Its record is stored first, and kept fresh from then
   *  on. Undefined while it cannot be stored: such a run is never ended as lost. */
  id: () => Promise<string | undefined>;
  /** Whether that process is gone. False whenever this one cannot be sure of it. */
  isGone: (processId: string) => Promise<boolean>;
  /** For abandoned receipts only. Without an owner id, every other process is a possible owner. */
  canRecover: (processId?: string, preparedAt?: Date) => Promise<boolean>;
  /** Adds what is ended for a gone process, in the order it was added. */
  onGone: (end: LostWorkEnder) => void;
  /** Records this process, keeps the record fresh and ends what gone processes left. */
  start: () => void;
  stop: () => void;
}

/**
 * Proof of life for processes that share a database but nothing else, so that a run can be ended
 * once its process is gone and never while it may live. The database's clock decides when a record
 * ran out. A process judges others only after its own renewals came on time for a whole lease:
 * after its own start, a database outage or a stall, every other one has had that time to renew.
 */
export function createProcessPresence({
  ttlMs = TTL_MS,
  beatMs = BEAT_MS,
  onError,
  isDraining = () => false,
  publicationFloor,
  ...store
}: ProcessPresenceDependencies): ProcessPresence {
  const own = randomUUID();
  const graceMs = 2 * beatMs;
  const enders: LostWorkEnder[] = [];
  let timer: NodeJS.Timeout | undefined;
  let sweeping = false;

  /** Since when, on this process's own clock, every renewal came on time and found the record. */
  let steady: number | undefined;
  /** When the newest renewal that succeeded was started. */
  let renewed = Number.NEGATIVE_INFINITY;

  /** True while the record was renewed recently enough to stay good well past now. */
  const fresh = () => performance.now() - renewed <= ttlMs / 2;

  /** True while this process has been steady for long enough to judge others. */
  function settled(): boolean {
    return steady != null && performance.now() - steady >= ttlMs && fresh();
  }

  /** Renews this record, and says whether this process may judge others. */
  async function beat(): Promise<boolean> {
    const started = performance.now();
    try {
      // Teardown can clear the publication tracker at its deadline while writes are
      // still unwinding. Renew the lease without advancing the floor during shutdown.
      const kept = await store.renewProcessPresence(
        own,
        ttlMs,
        isDraining() ? undefined : publicationFloor?.(),
      );
      const now = performance.now();
      /* Half a lease between two renewals: this server or its database was disturbed. */
      if (steady == null || !kept || now - renewed > ttlMs / 2) steady = now;
      renewed = Math.max(renewed, started);
      return settled();
    } catch (error) {
      steady = undefined;
      throw error;
    }
  }

  async function isGone(processId: string): Promise<boolean> {
    if (processId === own || !(await beat())) return false;
    const gone = await store.isProcessGone(processId, graceMs);
    /* The answer counts only if nothing disturbed this server while it was asked. */
    return gone && settled();
  }

  async function sweep(): Promise<void> {
    sweeping = true;
    try {
      if (!(await beat())) return;
      for (const gone of await store.listGoneProcesses(graceMs)) {
        let left = false;
        for (const end of enders) {
          try {
            /* Ending may take long, so the process is looked at again before each part of it. */
            if (!(await isGone(gone))) {
              left = true;
              break;
            }
            left = (await end(gone)) || left;
          } catch (error) {
            left = true;
            onError(error);
          }
        }
        if (!left) await store.removeGoneProcess(gone, graceMs);
      }
    } finally {
      sweeping = false;
    }
  }

  /* While a long sweep runs, and while this server drains its own runs, the ticks only renew. */
  const tick = () => void (sweeping || isDraining() ? beat() : sweep()).catch(onError);

  function start(): void {
    if (timer) return;
    tick();
    timer = setInterval(tick, beatMs);
    timer.unref();
  }

  return {
    async id() {
      start();
      /* A run that named a record about to run out, or gone, would be ended or never found. */
      if (!fresh()) await beat().catch(onError);
      return fresh() ? own : undefined;
    },
    isGone,
    async canRecover(processId, preparedAt) {
      if (processId === own || !(await beat())) return false;
      const target = processId ? { id: processId, preparedAt } : { except: own, preparedAt };
      return !(await store.hasLiveProcess(target, graceMs)) && settled();
    },
    onGone: (end) => void enders.push(end),
    start,
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
