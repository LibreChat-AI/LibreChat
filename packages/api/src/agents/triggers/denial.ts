import { ViolationTypes } from 'librechat-data-provider';
import type { Response } from 'express';
import { readTurnKind } from '../chat/origin';

/**
 * Answers an event's turn that the chat route denies with a status, where a person's chat reads a
 * stream: in a stream the trigger host cannot tell a refusal from a start of unknown outcome. A
 * denial without a type is a check that failed, which may pass when it is tried again.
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
  res.status(type === ViolationTypes.MESSAGE_LIMIT ? 429 : 403).json({ code: type });
  return true;
}
