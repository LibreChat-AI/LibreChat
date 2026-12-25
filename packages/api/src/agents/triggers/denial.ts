import { ViolationTypes } from 'librechat-data-provider';
import type { Response } from 'express';
import { readTurnKind } from '../chat/origin';

const PASSING: readonly string[] = [ViolationTypes.MESSAGE_LIMIT, ViolationTypes.BAN];

/**
 * Answers an event's turn that the chat route denies with a status, where a person's chat reads a
 * stream: in a stream the trigger host cannot tell a refusal from a start of unknown outcome. A
 * denial without a type is a check that failed. That, a limit and a ban may pass, so they are
 * answered as what is tried again.
 */
export function denyEvent(
  req: object,
  res: Pick<Response, 'status'>,
  denial: string | { type?: string },
): boolean {
  if (readTurnKind(req) !== 'event') return false;
  const type = typeof denial === 'string' ? undefined : denial.type;
  if (type == null) {
    res.status(503).json({ code: 'CHECK_FAILED' });
    return true;
  }
  res.status(PASSING.includes(type) ? 429 : 403).json({ code: type });
  return true;
}
