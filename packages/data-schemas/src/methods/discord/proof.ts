import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { DiscordProofView } from '~/models/discord/proof';
import { createDiscordProofModel } from '~/models/discord/proof';
import { createChannelIndexGate } from '../channelIndexes';
import { active, tenant } from './authority';
import { readServerTime } from './clock';

const hash: z.ZodType<string> = z.string().regex(/^[a-f\d]{64}$/);
export interface StartDiscordProof {
  stateHash: string;
  nonceHash: string;
  userId: string;
  sessionId: string;
  applicationId: string;
  ticketHash: string;
  revision: string;
  expiresAt: Date;
}
const started: z.ZodType<StartDiscordProof> = z.strictObject({
  stateHash: hash,
  nonceHash: hash,
  userId: z.string().regex(/^[a-f\d]{24}$/i),
  sessionId: z.string().regex(/^(?:[a-f\d]{24}|openid:[a-f\d]{64})$/i),
  applicationId: channelSnowflakeSchema,
  ticketHash: hash,
  revision: z.uuid(),
  expiresAt: z.date(),
});
export interface DiscordProofStorage {
  /**
   * Stores the state of one browser proof, replacing the user's earlier open proof for the same
   * ticket; false when the user or lifetime is not acceptable.
   */
  start(input: StartDiscordProof): Promise<boolean>;
  /** Consumes the state exactly once, also when the proof later fails. */
  consume(input: {
    stateHash: string;
    nonceHash: string;
    userId: string;
  }): Promise<DiscordProofView | null>;
}

function view(record: DiscordProofView): DiscordProofView {
  const { tenantId, userId, sessionId, applicationId, ticketHash, revision, expiresAt } = record;
  return { tenantId, userId, sessionId, applicationId, ticketHash, revision, expiresAt };
}

/** Transient state between accepting a `/link` ticket and Discord's identity callback. */
export function createDiscordProofStorage(db: typeof import('mongoose')): DiscordProofStorage {
  const model = createDiscordProofModel(db);
  const ready = createChannelIndexGate(() => [model]);
  return {
    async start(input) {
      const record = started.parse(input);
      await ready();
      const [live, now] = await Promise.all([
        active(db, record.userId, tenant()),
        readServerTime(db),
      ]);
      if (!live || !(record.expiresAt > now)) return false;
      // Only the newest proof for a ticket stays open, so a replayed accept cannot pile up states.
      // The unique (tenant, user, ticket) key makes the replacement atomic: of two concurrent
      // starts, the later write wins and the earlier state can no longer be consumed.
      const owner = {
        tenantId: tenant() ?? null,
        userId: record.userId,
        ticketHash: record.ticketHash,
      };
      const replace = () =>
        model.replaceOne(owner, { ...record, tenantId: tenant() }, { upsert: true });
      try {
        await replace();
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
        // A concurrent start inserted first; replace its row instead.
        await replace();
      }
      // Erasure sweeps this collection once: a state inserted after its sweep must not outlive it.
      if (await active(db, record.userId, tenant())) return true;
      await model.deleteOne({ stateHash: record.stateHash, tenantId: tenant() ?? null });
      return false;
    },
    async consume(input) {
      if (
        !hash.safeParse(input.stateHash).success ||
        !hash.safeParse(input.nonceHash).success ||
        !db.isValidObjectId(input.userId)
      )
        return null;
      const record = await model
        .findOneAndDelete({
          stateHash: input.stateHash,
          nonceHash: input.nonceHash,
          userId: input.userId,
          tenantId: tenant() ?? null,
        })
        .lean();
      if (!record) return null;
      const [live, now] = await Promise.all([
        active(db, record.userId, tenant()),
        readServerTime(db),
      ]);
      return live && record.expiresAt > now ? view(record) : null;
    },
  };
}
