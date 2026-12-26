import type { RunSecrets } from '~/agents/host/context';
import { getRunSecrets } from '~/agents/host/context';

interface Kept<T> {
  value: Promise<T>;
  until: number;
}

/**
 * What a run that was handed over has read of its servers, kept in memory for that run alone. Its
 * process cannot use the shared read caches, which are encrypted. An entry lasts as long as it
 * would there, so access that is taken away ends for a long run as well.
 */
export class RunReads<T> {
  private readonly runs = new WeakMap<RunSecrets, Map<string, Kept<T>>>();

  constructor(private readonly ttl: number) {}

  /** A read under way is shared, and one that failed is made again. */
  read(key: string, load: () => Promise<T>): Promise<T> {
    const run = getRunSecrets();
    if (!run || this.ttl <= 0) return load();
    const kept = this.runs.get(run) ?? new Map<string, Kept<T>>();
    this.runs.set(run, kept);
    const known = kept.get(key);
    if (known && Date.now() < known.until) return known.value;
    const entry = { value: load(), until: Date.now() + this.ttl };
    kept.set(key, entry);
    entry.value.catch(() => {
      if (kept.get(key) === entry) kept.delete(key);
    });
    return entry.value;
  }

  /** For a run that has just had a server inspected. */
  forget(): void {
    const run = getRunSecrets();
    if (run) this.runs.delete(run);
  }
}
