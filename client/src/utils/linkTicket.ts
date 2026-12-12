import { channelConfigSchema } from 'librechat-data-provider';
import { linkTicketKey } from './redirect';
const ticketPattern = /^(?:discord\.)?[A-Za-z0-9_-]{43}$/;
const maxAgeMs = channelConfigSchema.shape.ticketLifetimeMs.removeDefault().maxValue ?? 0;
interface PendingTicket {
  ticket: string;
  savedAt: number;
  expiresAtMs: number;
}

export function fromFragment(fragment: string): PendingTicket | undefined {
  if (!ticketPattern.test(fragment)) return undefined;
  const savedAt = Date.now();
  return { ticket: fragment, savedAt, expiresAtMs: savedAt + maxAgeMs };
}

interface StoredLink {
  pending?: PendingTicket;
  expiredDiscord: boolean;
}

export function readLinkTicket(): StoredLink {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(linkTicketKey) ?? 'null');
    const now = Date.now();
    if (
      saved &&
      typeof saved.ticket === 'string' &&
      ticketPattern.test(saved.ticket) &&
      Number.isSafeInteger(saved.savedAt) &&
      saved.savedAt <= now
    ) {
      const limit = saved.savedAt + maxAgeMs;
      const expiresAtMs = saved.expiresAtMs ?? limit;
      if (Number.isSafeInteger(expiresAtMs)) {
        const deadline = Math.min(expiresAtMs, limit);
        if (deadline <= now) return { expiredDiscord: saved.ticket.startsWith('discord.') };
        return {
          pending: { ticket: saved.ticket, savedAt: saved.savedAt, expiresAtMs: deadline },
          expiredDiscord: false,
        };
      }
    }
  } catch {
    /* Tab storage can be blocked. */
  }
  return { expiredDiscord: false };
}

export function discardExpiredLink() {
  try {
    if (!readLinkTicket().pending) window.sessionStorage.removeItem(linkTicketKey);
  } catch {
    /* Tab storage can be blocked. */
  }
}
