import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Keyv } from 'keyv';
import type { TurnGeneration } from './context';
import { ioredisClient, standardCache } from '~/cache';
import { RUN_TICKET_LIFETIME_MS } from './ticket';
import { withKeyLock } from '~/utils/keylock';

const NAMESPACE = 'AGENT_HOST_TICKETS';
/** Forced renewals of one user's tokens are at least this far apart, whatever their runs ask for. */
const RENEWAL_INTERVAL_MS = 60 * 1000;

export const turnSchema: z.ZodType<TurnGeneration> = z.object({
  streamId: z.string().min(1),
  createdAt: z.number(),
});

/** What became of the run a ticket was issued for, known to every web process. */
export interface TicketLedger {
  end: (ticketId: string, at?: number) => Promise<void>;
  /** Names the generation of a chat turn, whose end its job says. */
  follow: (ticketId: string, turn: TurnGeneration) => Promise<void>;
  /** When the run ended, or the generation that says so. Nothing while neither is known. */
  read: (ticketId: string) => Promise<number | TurnGeneration | undefined>;
  /** Whether a run may have this user's tokens renewed early now. Counts as a renewal if so. */
  claimRenewal: (userId: string) => Promise<boolean>;
}

interface TicketStorage {
  open: () => Pick<Keyv, 'get' | 'set'>;
  ends?: {
    read(key: string): Promise<number | undefined>;
    record(key: string, at: number): Promise<boolean>;
  };
}

function hostStorage(): TicketStorage {
  const redis = ioredisClient;
  return {
    open: () =>
      standardCache(NAMESPACE, RUN_TICKET_LIFETIME_MS, undefined, { throwOnErrors: true }),
    ends: redis
      ? {
          read: async (key) => {
            const value = await redis.get(key);
            return value == null ? undefined : Number(value);
          },
          record: async (key, at) =>
            (await redis.set(key, at, 'PX', RUN_TICKET_LIFETIME_MS, 'NX')) === 'OK',
        }
      : undefined,
  };
}

/**
 * Written by the web process for the runs it handed over, and by whichever process ends a run
 * whose own process is gone. An entry is kept for as long as the ticket's own signature would
 * still be good, or an ended ticket would become good again. A store that cannot be read throws,
 * so that no ticket counts as current because nobody could tell.
 */
export function createTicketLedger({ open, ends }: TicketStorage = hostStorage()): TicketLedger {
  // The end has its own key so a delayed generation report cannot replace it.
  const endKey = (id: string) => `${NAMESPACE}:end:${id}`;
  const record = (id: string, value: number | TurnGeneration) =>
    withKeyLock(endKey(id), async () => {
      const store = open();
      if (typeof (await store.get(id)) === 'number') return;
      if (ends && typeof value === 'number' && !(await ends.record(endKey(id), value))) return;
      // Keep the entry readable by earlier web processes too.
      await store.set(id, value, RUN_TICKET_LIFETIME_MS);
    });
  return {
    end: (id, at = Date.now()) => record(id, at),
    follow: record,
    read: async (ticketId) => {
      const [entry, end] = await Promise.all([
        open().get<unknown>(ticketId),
        ends?.read(endKey(ticketId)),
      ]);
      if (end != null) return end;
      return typeof entry === 'number' ? entry : turnSchema.safeParse(entry).data;
    },
    claimRenewal: async (userId) => {
      const store = open();
      const key = `renewed:${userId}`;
      if ((await store.get(key)) != null) return false;
      await store.set(key, Date.now(), RENEWAL_INTERVAL_MS);
      return true;
    },
  };
}

/** A resume changes the handover ID but keeps this generation and its end. */
export function generationKey(streamId: string, createdAt: number): string {
  return `generation:${createdAt}:${streamId}`;
}

export function createRunSettlementHandler(
  config: Pick<AppConfig, 'endpoints'>,
  tickets: Pick<TicketLedger, 'end'> = createTicketLedger(),
): ((streamId: string, createdAt: number, at?: number) => void) | undefined {
  if (!config.endpoints?.agents?.host) return;
  return (streamId, createdAt, at) => {
    void tickets.end(generationKey(streamId, createdAt), at).catch(() => {
      logger.warn('[agent host] The end of a generation was not recorded');
    });
  };
}
