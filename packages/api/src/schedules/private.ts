import type { RequestHandler } from 'express';

export const FIXED_STOP_HEADER = 'x-librechat-fixed-stop-token' as const;

export function isPrivateScheduleStream(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('fixed-schedule:');
}

/** Private occurrence job IDs are never public chat handles. */
export const rejectPrivateScheduleStream: RequestHandler = (req, res, next) => {
  const { streamId, conversationId } = req.params;
  const body = req.body;
  if (
    isPrivateScheduleStream(streamId) ||
    isPrivateScheduleStream(conversationId) ||
    isPrivateScheduleStream(req.query.conversationId) ||
    isPrivateScheduleStream(body?.streamId) ||
    isPrivateScheduleStream(body?.conversationId) ||
    isPrivateScheduleStream(body?.abortKey)
  ) {
    res.status(404).json({ error: 'Generation not found' });
    return;
  }
  next();
};
