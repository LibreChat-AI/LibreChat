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

export function readLinkTicket(): PendingTicket | undefined {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(linkTicketKey) ?? 'null');
    if (
      saved &&
      typeof saved.ticket === 'string' &&
      ticketPattern.test(saved.ticket) &&
      Number.isSafeInteger(saved.savedAt) &&
      saved.savedAt <= Date.now() &&
      Date.now() - saved.savedAt < maxAgeMs
    ) {
      const expiresAtMs = saved.expiresAtMs ?? saved.savedAt + maxAgeMs;
      if (Number.isSafeInteger(expiresAtMs) && expiresAtMs > Date.now())
        return {
          ticket: saved.ticket,
          savedAt: saved.savedAt,
          expiresAtMs: Math.min(expiresAtMs, saved.savedAt + maxAgeMs),
        };
    }
    window.sessionStorage.removeItem(linkTicketKey);
  } catch {
    /* Invalid or blocked tab storage is treated as an absent ticket. */
  }
  return undefined;
}
