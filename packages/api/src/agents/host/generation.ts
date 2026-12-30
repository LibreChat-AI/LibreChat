import { logger } from '@librechat/data-schemas';
import type { IncomingHttpHeaders } from 'node:http';
import type { Response } from 'express';
import type { TurnGeneration } from './context';
import { getRunTicketId, nameRunTurn } from './context';
import { updateChatTurnState } from '../chat/state';
import { createTicketLedger } from './ledger';

/** Between the two processes only: the web process keeps it from the browser. */
export const TURN_GENERATION_HEADER = 'x-lc-turn-generation';

/**
 * Says which generation the turn has begun or goes on with, before the turn is answered. A turn
 * that another process handed over also names it to that process, which so knows whose end is the
 * end of the turn's ticket.
 */
export function announceTurn(
  req: object,
  res: Pick<Response, 'headersSent' | 'setHeader'>,
  { streamId, createdAt }: TurnGeneration,
): void {
  updateChatTurnState(req, { streamId });
  nameRunTurn({ streamId, createdAt });
  const id = getRunTicketId();
  if (!id) return;
  // Keep the generation through a lost first reply, even after a subsequent resume.
  void createTicketLedger()
    .follow(id, { streamId, createdAt })
    .catch(() => {
      logger.warn('[agent host] The generation of a turn was not recorded');
    });
  if (res.headersSent) return;
  res.setHeader(
    TURN_GENERATION_HEADER,
    `${createdAt}:${Buffer.from(streamId).toString('base64url')}`,
  );
}

/** The generation an answer names. Nothing where the turn began none, such as a refusal. */
export function readTurnGeneration(headers: IncomingHttpHeaders): TurnGeneration | undefined {
  const value = headers[TURN_GENERATION_HEADER];
  const [, createdAt, streamId] =
    typeof value === 'string' ? (/^(\d{1,15}):([\w-]+)$/.exec(value) ?? []) : [];
  if (!createdAt || !streamId) return undefined;
  return { createdAt: Number(createdAt), streamId: Buffer.from(streamId, 'base64url').toString() };
}
