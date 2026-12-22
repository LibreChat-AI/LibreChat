import type { ChatTransport } from '../types';

/**
 * Stops a turn the server has not answered: it may be running with nothing naming it yet. The
 * server finds it by its conversation, and if it only appears afterwards, by the generation the
 * status route then names.
 */
export async function stopUnanswered(
  transport: Pick<ChatTransport, 'abort' | 'getStatus'>,
  turn: { chatId: string; endpoint: string },
): Promise<void> {
  await transport.abort(turn);
  const status = await transport.getStatus?.(turn.chatId);
  if (status?.active === true) {
    await transport.abort({
      ...turn,
      streamId: status.streamId,
      generationCreatedAt: status.createdAt,
    });
  }
}
