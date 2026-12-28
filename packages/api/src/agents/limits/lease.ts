import type { RunSlots } from './slots';

export interface LeaseOptions {
  slots: RunSlots;
  owner: string;
  id: string;
  /** This lease's own name, apart from any other holder of the same slot. */
  holder: string;
  leaseMs: number;
  onError: (error: unknown) => void;
  /** Once this returns false the lease is left to lapse. */
  alive?: () => boolean;
}

/**
 * Renews an acquired slot three times per lease. The returned function stops renewing and settles
 * once no renewal is in flight, so a late one cannot re-add a slot after it is freed. Only its
 * first call returns true.
 */
export function keepLease({
  slots,
  owner,
  id,
  holder,
  leaseMs,
  onError,
  alive = () => true,
}: LeaseOptions): () => Promise<boolean> {
  let done = false;
  let renewal: Promise<void> = Promise.resolve();
  const timer = setInterval(
    () => {
      if (!alive()) {
        clearInterval(timer);
        return;
      }
      /** One at a time, so waiting for the last one covers them all. */
      renewal = renewal
        .then(() => (done ? undefined : slots.adopt(owner, id, holder, leaseMs)))
        .catch(onError);
    },
    Math.max(1000, Math.floor(leaseMs / 3)),
  );
  timer.unref();
  return async () => {
    if (done) return false;
    done = true;
    clearInterval(timer);
    await renewal;
    return true;
  };
}
