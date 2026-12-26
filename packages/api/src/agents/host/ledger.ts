import { z } from 'zod';
import type { Keyv } from 'keyv';
import { RUN_TICKET_LIFETIME_MS } from './ticket';
import { standardCache } from '~/cache';

const NAMESPACE = 'AGENT_HOST_TICKETS';
/** Forced renewals of one user's tokens are at least this far apart, whatever their runs ask for. */
const RENEWAL_INTERVAL_MS = 60 * 1000;

/** The generation a chat turn began, or the one it answered. */
export interface TurnGeneration {
  streamId: string;
  createdAt: number;
}

export const turnSchema: z.ZodType<TurnGeneration> = z.object({
  streamId: z.string().min(1),
  createdAt: z.number(),
});

/** What became of the run a ticket was issued for, known to every web process. */
export interface TicketLedger {
  end: (ticketId: string) => Promise<void>;
  /** Names the generation of a chat turn, whose end its job says. */
  follow: (ticketId: string, turn: TurnGeneration) => Promise<void>;
  /** When the run ended, or the generation that says so. Nothing while neither is known. */
  read: (ticketId: string) => Promise<number | TurnGeneration | undefined>;
  /** Whether a run may have this user's tokens renewed early now. Counts as a renewal if so. */
  claimRenewal: (userId: string) => Promise<boolean>;
}

/**
 * Written by the web process for the runs it handed over, and by whichever process ends a run
 * whose own process is gone. An entry is kept for as long as the ticket's own signature would
 * still be good, or an ended ticket would become good again. A store that cannot be read throws,
 * so that no ticket counts as current because nobody could tell.
 */
export function createTicketLedger(
  open: () => Pick<Keyv, 'get' | 'set'> = () =>
    standardCache(NAMESPACE, RUN_TICKET_LIFETIME_MS, undefined, { throwOnErrors: true }),
): TicketLedger {
  return {
    end: async (ticketId) => {
      await open().set(ticketId, Date.now(), RUN_TICKET_LIFETIME_MS);
    },
    follow: async (ticketId, turn) => {
      await open().set(ticketId, turn, RUN_TICKET_LIFETIME_MS);
    },
    read: async (ticketId) => {
      const entry: unknown = await open().get(ticketId);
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
