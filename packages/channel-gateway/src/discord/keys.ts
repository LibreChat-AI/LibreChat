import { z } from 'zod';
import { createPublicKey, verify } from 'node:crypto';
import { discordKeyManifest, discordSignedManifest } from 'librechat-data-provider';
import type { KeyObject } from 'node:crypto';

const prefix = Buffer.from('302a300506032b6570032100', 'hex');

export class DiscordEdgeKeys {
  private issuedAt = -1;
  private expiresAt = 0;
  private refreshAt = 0;
  private tolerance = 0;
  private maxBytes = 0;
  private applications = new Map<string, KeyObject>();
  private pending?: Promise<void>;
  private recheck?: Promise<boolean>;
  private rereadOk = true;
  private lookedUpAt = 0;
  private complete = false;
  private interval = 1000;
  private wait = 500;
  private readonly verifier: KeyObject;
  constructor(
    pin: string,
    private readonly load: () => Promise<unknown>,
  ) {
    this.verifier = createPublicKey({
      key: Buffer.from(pin, 'base64'),
      format: 'der',
      type: 'spki',
    });
    if (this.verifier.asymmetricKeyType !== 'ed25519')
      throw new Error('Invalid Discord edge verifier');
  }

  private async update() {
    const envelope = discordSignedManifest.parse(await this.load());
    if (
      !verify(
        null,
        Buffer.from(envelope.payload),
        this.verifier,
        Buffer.from(envelope.signature, 'base64url'),
      )
    )
      throw new Error('Invalid Discord key manifest');
    const doc = discordKeyManifest.parse(JSON.parse(envelope.payload));
    const now = Date.now();
    const lifetime = doc.expiresAt - doc.issuedAt;
    if (
      doc.issuedAt < this.issuedAt ||
      doc.issuedAt > now + 1000 ||
      doc.expiresAt <= now ||
      lifetime < 1000 ||
      lifetime > 60_000
    )
      throw new Error('Stale Discord key manifest');
    const keys = new Map<string, KeyObject>();
    for (const app of doc.applications) {
      if (keys.has(app.id)) throw new Error('Duplicate Discord application key');
      keys.set(
        app.id,
        createPublicKey({
          key: Buffer.concat([prefix, Buffer.from(app.key, 'hex')]),
          format: 'der',
          type: 'spki',
        }),
      );
    }
    this.issuedAt = doc.issuedAt;
    this.expiresAt = doc.expiresAt;
    this.refreshAt = doc.issuedAt + Math.floor(lifetime / 2);
    this.tolerance = doc.signatureToleranceSeconds * 1000;
    this.maxBytes = doc.maxBodyBytes;
    this.applications = keys;
    this.complete = doc.complete === true;
    this.interval = doc.rereadIntervalMs ?? 1000;
    this.wait = doc.rereadWaitMs ?? 500;
  }

  async sync(): Promise<void> {
    this.pending ??= this.update().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  /**
   * One fresh manifest read shared by every request that meets an unknown id meanwhile, at most
   * once per `rereadIntervalMs`. It starts after any refresh already in flight, which may predate
   * the id. False when the read failed, and for the rest of that interval.
   */
  private reread(): Promise<boolean> {
    if (this.recheck) return this.recheck;
    if (Date.now() - this.lookedUpAt < this.interval) return Promise.resolve(this.rereadOk);
    this.lookedUpAt = Date.now();
    const earlier = this.pending;
    this.recheck = (async () => {
      await earlier?.catch(() => {});
      await this.sync();
      return true;
    })()
      .catch(() => false)
      .then((ok) => {
        this.rereadOk = ok;
        return ok;
      })
      .finally(() => {
        this.recheck = undefined;
      });
    return this.recheck;
  }

  get ready(): boolean {
    return Date.now() < this.expiresAt;
  }

  async inspect(
    id: string,
    raw: Buffer,
    timestamp: string,
    signature: string,
    /** The longest a re-read may hold the acknowledgement, whatever the manifest asks. */
    cap = Infinity,
  ): Promise<'ping' | 'relay' | 400 | 401 | 413> {
    if (Date.now() >= this.refreshAt && !this.pending) {
      this.refreshAt = Date.now() + 1000;
      void this.sync().catch(() => {});
    }
    // Core independently verifies the original bytes while key distribution recovers.
    if (Date.now() >= this.expiresAt) return 'relay';
    if (raw.length > this.maxBytes) return 413;
    if (Math.abs(Date.now() - Number(timestamp) * 1000) > this.tolerance) return 401;
    let key = this.applications.get(id);
    // A just-registered application may arrive before the next refresh: read the manifest
    // again instead of relaying bytes nobody has verified. A failed read leaves it to the API.
    if (!key && this.complete) {
      if (!(await within(this.reread(), Math.min(this.wait, cap)))) return 'relay';
      key = this.applications.get(id);
    }
    // A partial manifest leaves the rest to the API, which verifies the original bytes.
    if (!key) return this.complete ? 401 : 'relay';
    if (
      !verify(
        null,
        Buffer.concat([Buffer.from(timestamp), raw]),
        key,
        Buffer.from(signature, 'hex'),
      )
    )
      return 401;
    let value: unknown;
    try {
      value = JSON.parse(raw.toString('utf8'));
    } catch {
      return 400;
    }
    const body = interaction.safeParse(value);
    if (!body.success || body.data.application_id !== id) return 400;
    return body.data.type === 1 ? 'ping' : 'relay';
  }
}

/** The read keeps going for later requests; this one stops waiting after `ms`. */
function within(work: Promise<boolean>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void work.then((ok) => {
      clearTimeout(timer);
      resolve(ok);
    });
  });
}

const interaction = z.object({ application_id: z.string(), type: z.number().int() });
