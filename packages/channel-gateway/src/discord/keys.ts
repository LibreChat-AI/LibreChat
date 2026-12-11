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
  }

  async sync(): Promise<void> {
    this.pending ??= this.update().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  get ready(): boolean {
    return Date.now() < this.expiresAt;
  }

  async inspect(
    id: string,
    raw: Buffer,
    timestamp: string,
    signature: string,
  ): Promise<'ping' | 'relay' | 400 | 401 | 413> {
    if (Date.now() >= this.refreshAt && !this.pending) {
      this.refreshAt = Date.now() + 1000;
      void this.sync().catch(() => {});
    }
    // Core independently verifies the original bytes while key distribution recovers.
    if (Date.now() >= this.expiresAt) return 'relay';
    if (raw.length > this.maxBytes) return 413;
    const key = this.applications.get(id);
    if (Math.abs(Date.now() - Number(timestamp) * 1000) > this.tolerance) return 401;
    // A just-registered application may arrive before the next refresh. The API
    // verifies the original bytes with the current key before it can answer.
    if (!key) return 'relay';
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

const interaction = z.object({ application_id: z.string(), type: z.number().int() });
