import jwt from 'jsonwebtoken';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TurnGeneration } from './ledger';

interface RunContext {
  ticket: string;
  turn?: TurnGeneration;
}

const runs = new AsyncLocalStorage<RunContext>();

/** The ticket of the run this code belongs to, its background tools included. */
export function getRunTicket(): string | undefined {
  return runs.getStore()?.ticket;
}

/** Runs `work`, and everything it starts, as part of the run the ticket was issued for. */
export function withRunTicket<T>(ticket: string, work: () => T): T {
  return runs.run({ ticket }, work);
}

/** Keeps the generation this run's chat turn began or goes on with, for the run's own questions. */
export function nameRunTurn(turn: TurnGeneration): void {
  const run = runs.getStore();
  if (run) run.turn = turn;
}

export function getRunTurn(): TurnGeneration | undefined {
  return runs.getStore()?.turn;
}

/** Tells the tickets of two hand-overs apart. Undefined for a run that was not handed over. */
export function getRunTicketId(): string | undefined {
  const ticket = getRunTicket();
  const payload = ticket ? jwt.decode(ticket, { json: true }) : null;
  return payload?.jti;
}
