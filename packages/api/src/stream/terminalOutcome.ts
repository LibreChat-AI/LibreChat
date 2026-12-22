import { endedWithoutSummary } from 'librechat-data-provider';
import type { Agents } from 'librechat-data-provider';
import type { JobStatus } from './interfaces/IJobStore';
import type { ServerSentEvent } from '../types/events';

type Source = {
  createdAt: number;
  completedAt?: number;
  userMessage?: { messageId?: string };
  responseMessageId?: string;
  idempotencyClientRequestId?: string;
  terminalPersistencePending?: boolean;
};

/** Projects only the identifiers, times and disposition a client that left can consume. */
export function terminalOutcome(
  status: JobStatus,
  source: Source,
  event?: ServerSentEvent | string,
): Agents.TerminalOutcome | undefined {
  if (
    source.terminalPersistencePending ||
    (status !== 'complete' && status !== 'aborted' && status !== 'error')
  )
    return;
  let frame: ServerSentEvent | undefined;
  try {
    frame = typeof event === 'string' ? JSON.parse(event) : event;
  } catch {
    return;
  }
  const final = frame && 'final' in frame ? frame : undefined;
  const reply = final?.responseMessage;
  const userMessageId = final?.requestMessage?.messageId ?? source.userMessage?.messageId;
  const responseMessageId = reply?.messageId ?? source.responseMessageId;
  if (!userMessageId || !responseMessageId) return;
  if (
    final?.aborted ||
    final?.earlyAbort ||
    reply?.unfinished ||
    endedWithoutSummary(reply?.content)
  )
    status = 'aborted';
  else if (final?.error || reply?.error || final?.terminalStatus === 'error') status = 'error';
  return {
    createdAt: source.createdAt,
    status,
    userMessageId,
    responseMessageId,
    clientRequestId: source.idempotencyClientRequestId,
    completedAt: source.completedAt,
  };
}
