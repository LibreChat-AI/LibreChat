import { createHash } from 'crypto';

const MAX_REFUSALS = 10_000;

/** The parts of a resolved server config that decide what the server sees. */
interface Contact {
  type?: string;
  url?: string;
  proxy?: unknown;
  headers?: Record<string, string>;
  updatedAt?: number;
}

/**
 * Servers that answered a tool listing without a sign-in by asking for one (401). A passive listing
 * skips them, so it does not ask every server again for each person and each page.
 *
 * Only that answer is kept, never a tool. It is filed under what the server saw: the address and the
 * resolved headers. A server that receives a person's own values is therefore remembered for that
 * person alone, and an edited server is asked again.
 */
export class ListingRefusals {
  private readonly refusedAt = new Map<string, number>();

  /** Whether the server refused within `maxAgeMs`. */
  has(config: Contact, maxAgeMs: number): boolean {
    const refusedAt = this.refusedAt.get(this.getKey(config));
    return refusedAt != null && Date.now() - refusedAt < maxAgeMs;
  }

  add(config: Contact): void {
    const key = this.getKey(config);
    this.refusedAt.delete(key);
    this.refusedAt.set(key, Date.now());
    if (this.refusedAt.size > MAX_REFUSALS) {
      const [oldest] = this.refusedAt.keys();
      this.refusedAt.delete(oldest);
    }
  }

  delete(config: Contact): void {
    this.refusedAt.delete(this.getKey(config));
  }

  private getKey({ type, url, headers, proxy, updatedAt }: Contact): string {
    return createHash('sha256')
      .update(JSON.stringify([type, url, headers, proxy, updatedAt]))
      .digest('base64url');
  }
}
