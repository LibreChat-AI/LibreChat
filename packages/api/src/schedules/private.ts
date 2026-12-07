import type { RequestHandler } from 'express';

export function isPrivateScheduleStream(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('fixed-schedule:');
}

/** Private occurrence jobs have no public chat handle or attachment route. */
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
