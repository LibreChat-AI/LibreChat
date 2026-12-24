import jwt from 'jsonwebtoken';
import { AsyncLocalStorage } from 'node:async_hooks';

const tickets = new AsyncLocalStorage<string>();

/** The ticket of the run this code belongs to, its background tools included. */
export function getRunTicket(): string | undefined {
  return tickets.getStore();
}

/** Runs `work`, and everything it starts, as part of the run the ticket was issued for. */
export function withRunTicket<T>(ticket: string, work: () => T): T {
  return tickets.run(ticket, work);
}

/** Tells the tickets of two hand-overs apart. Undefined for a run that was not handed over. */
export function getRunTicketId(): string | undefined {
  const ticket = getRunTicket();
  const payload = ticket ? jwt.decode(ticket, { json: true }) : null;
  return payload?.jti;
}
