import { MemoryStore, rateLimit } from 'express-rate-limit';
import type { TExhibitsConfig } from 'librechat-data-provider';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { LimiterDependencies } from '~/middleware/limiter';

const MINUTE_MS = 60_000;

type Limits = Pick<
  TExhibitsConfig['live']['mcp'],
  'callsPerMinute' | 'callsPerMinuteTotal' | 'callsPerMinutePerServer'
>;

export interface CountedCall {
  user: CapabilityUser;
  artifactId: string;
  /** Names one server of the deployment or of a person, so that equal names do not mix. */
  serverId: string;
}

/** Counts one call and says whether it is within all limits. */
export type CountCall = (call: CountedCall, limits: Limits) => Promise<boolean>;

/** Counted in Redis where there is one, so the limits hold across servers. */
export function createCallCounter({
  limiterCache,
}: Pick<LimiterDependencies, 'limiterCache'>): CountCall {
  const open = (namespace: string) => {
    const store = limiterCache(namespace) ?? new MemoryStore();
    /** Tells the store how long a window is, which is all that is wanted of it here. */
    rateLimit({ windowMs: MINUTE_MS, store });
    return async (parts: string[], max: number): Promise<boolean> =>
      (await store.increment(JSON.stringify(parts))).totalHits <= max;
  };
  const isArtifactFree = open('artifact_live_call_limiter');
  const isPersonFree = open('artifact_live_user_limiter');
  const isServerFree = open('artifact_live_server_limiter');

  return async ({ user, artifactId, serverId }, limits) => {
    const tenant = user.tenantId ?? '';
    return (
      (await isArtifactFree([tenant, user.id, artifactId], limits.callsPerMinute)) &&
      (await isPersonFree([tenant, user.id], limits.callsPerMinuteTotal)) &&
      (limits.callsPerMinutePerServer === undefined ||
        (await isServerFree([tenant, serverId], limits.callsPerMinutePerServer)))
    );
  };
}

/** How many may hold a place of this name at the same time. */
export type Need = readonly [name: string, max: number];

interface Waiting {
  needs: readonly Need[];
  start: () => void;
}

/**
 * Places in this process. Whoever finds one taken waits, so that a page with many calls gets all of
 * its answers. The one who has waited longest goes first, but does not hold up others who need
 * different places.
 */
export class Places {
  private readonly taken = new Map<string, number>();
  private readonly waiting = new Set<Waiting>();

  /** Resolves with the function that gives the places back. Rejects when the signal ends first. */
  take(needs: readonly Need[], signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const leave = () => {
        this.waiting.delete(entry);
        reject(signal.reason);
      };
      const entry: Waiting = {
        needs,
        start: () => {
          signal.removeEventListener('abort', leave);
          this.add(needs, 1);
          let isBack = false;
          resolve(() => {
            if (!isBack) {
              isBack = true;
              this.add(needs, -1);
              this.next();
            }
          });
        },
      };
      signal.addEventListener('abort', leave, { once: true });
      this.waiting.add(entry);
      this.next();
    });
  }

  private add(needs: readonly Need[], change: 1 | -1): void {
    for (const [name] of needs) {
      const count = (this.taken.get(name) ?? 0) + change;
      if (count > 0) {
        this.taken.set(name, count);
      } else {
        this.taken.delete(name);
      }
    }
  }

  private next(): void {
    for (const entry of this.waiting) {
      if (entry.needs.every(([name, max]) => (this.taken.get(name) ?? 0) < max)) {
        this.waiting.delete(entry);
        entry.start();
      }
    }
  }
}
